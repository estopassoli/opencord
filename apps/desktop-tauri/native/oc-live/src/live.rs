//! A live: conecta na sala do LiveKit como o participante da live (`<userId>:live`, token emitido pela API), publica
//! o vídeo pré-codificado (captura → NV12 na GPU → H.264 da placa) e o áudio do sistema (oc-audio, "tudo menos o
//! OpenCord"). Configuração numa linha JSON no stdin; avisos em JSON por linha no stdout; "stop" no stdin encerra.

use std::io::{BufRead, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use livekit::options::{TrackPublishOptions, VideoCodec, VideoEncoderBackend, VideoEncoding};
use livekit::prelude::*;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};
use serde::Deserialize;
use serde_json::json;
use windows::core::Interface;
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Multithread};
use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::{GraphicsCaptureApi, InternalCaptureControl};
use windows_capture::monitor::Monitor;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings, MinimumUpdateIntervalSettings,
    SecondaryWindowSettings, Settings,
};
use windows_capture::window::Window;

use crate::adapt::{Adapter, Level};
use crate::encoder::{Config as EncConfig, Control, Dev, Encoder, Exit, Input, Tex};
use crate::gpu::Converter;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub url: String,
    pub token: String,
    /// `window:<hwnd>` ou `screen:<hmonitor>` (ids do `sources`)
    pub source: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// bps
    pub bitrate: u32,
    #[serde(default = "yes")]
    pub cursor: bool,
    /// com áudio: o pid do app (o som dele e dos filhos fica de fora) e o caminho do oc-audio.exe
    pub audio_except_pid: Option<u32>,
    pub oc_audio: Option<String>,
}

fn yes() -> bool {
    true
}

/// um aviso para o app (uma linha JSON no stdout)
pub fn say(v: serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

#[derive(Clone)]
pub(crate) struct Flags {
    /// tamanho e fps da saída (a captura é convertida para isso na GPU)
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub tx: SyncSender<Input>,
    pub ctl: Arc<Control>,
    pub start: Instant,
    /// o encoder é criado com o device da captura (o mesmo da textura): o handler entrega o device para a thread dele
    pub dev_tx: SyncSender<Dev>,
    pub dropped: Arc<AtomicU64>,
    /// avisos em JSON no stdout (a live); no `clip` o stdout é o vídeo e o aviso vai para o stderr
    pub json_out: bool,
}

pub(crate) struct Capture {
    conv: Converter,
    tx: SyncSender<Input>,
    ctl: Arc<Control>,
    start: Instant,
    dropped: Arc<AtomicU64>,
    json_out: bool,
    /// sem `MinUpdateInterval` no Windows (antes do 11 24H2) a captura chega no ritmo do monitor: o handler segura o fps
    pacer: Pacer,
    /// fps com que a captura começou e o limite dela nesse fps
    fps: u32,
    pace: Option<Duration>,
}

/// Limite de fps na mão: quadros acima do pedido ficam de fora (tolerância de 1/4 de quadro para o ritmo do monitor não
/// derrubar 60 em 48); atrasou mais de um quadro, recomeça a grade a partir de agora. `None` = sem limite.
pub(crate) struct Pacer {
    iv: Option<Duration>,
    due: Option<Instant>,
}

impl Pacer {
    pub(crate) fn new(iv: Option<Duration>) -> Self {
        Self { iv, due: None }
    }

    /// troca o limite sem perder a grade de tempo
    pub(crate) fn set(&mut self, iv: Option<Duration>) {
        if self.iv != iv {
            *self = Self::new(iv);
        }
    }

    /// este quadro entra?
    pub(crate) fn take(&mut self, now: Instant) -> bool {
        let Some(iv) = self.iv else { return true };
        if self.due.is_some_and(|due| now + iv / 4 < due) {
            return false;
        }
        let base = self.due.filter(|due| *due + iv > now).unwrap_or(now);
        self.due = Some(base + iv);
        true
    }
}

/// Opções da captura que este Windows aceita. O windows-capture recusa começar se uma opção fora do padrão não existe
/// no sistema: tirar a borda amarela (`IsBorderRequired`) é do Windows 11, o cursor ligável é do Windows 10 2004 e o
/// intervalo mínimo entre quadros (`MinUpdateInterval`) é do Windows 11 24H2. No Windows 10 dava
/// `BorderConfigUnsupported` e a live não começava.
pub(crate) fn capture_options(
    cursor: bool,
    fps: u32,
) -> (CursorCaptureSettings, DrawBorderSettings, MinimumUpdateIntervalSettings) {
    let cursor = if !GraphicsCaptureApi::is_cursor_settings_supported().unwrap_or(false) {
        CursorCaptureSettings::Default
    } else if cursor {
        CursorCaptureSettings::WithCursor
    } else {
        CursorCaptureSettings::WithoutCursor
    };
    let border = if GraphicsCaptureApi::is_border_settings_supported().unwrap_or(false) {
        DrawBorderSettings::WithoutBorder
    } else {
        DrawBorderSettings::Default
    };
    let interval = if GraphicsCaptureApi::is_minimum_update_interval_supported().unwrap_or(false) {
        MinimumUpdateIntervalSettings::Custom(frame_interval(fps))
    } else {
        MinimumUpdateIntervalSettings::Default
    };
    (cursor, border, interval)
}

pub(crate) fn frame_interval(fps: u32) -> Duration {
    Duration::from_micros(1_000_000 / fps.max(1) as u64)
}

impl GraphicsCaptureApiHandler for Capture {
    type Flags = Flags;
    type Error = String;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        // a captura, a conversão e o encoder usam o mesmo device em threads diferentes
        if let Ok(mt) = ctx.device_context.cast::<ID3D11Multithread>() {
            unsafe {
                let _ = mt.SetMultithreadProtected(true);
            }
        }
        let f = ctx.flags;
        let conv = Converter::new(&ctx.device, &ctx.device_context, f.width, f.height, f.fps)
            .map_err(|e| format!("conversão na GPU: {e}"))?;
        f.dev_tx.send(Dev(ctx.device.clone())).map_err(|_| "encoder não iniciou".to_string())?;
        let pace = (!GraphicsCaptureApi::is_minimum_update_interval_supported().unwrap_or(false))
            .then(|| frame_interval(f.fps));
        Ok(Self {
            conv,
            tx: f.tx,
            ctl: f.ctl,
            start: f.start,
            dropped: f.dropped,
            json_out: f.json_out,
            pacer: Pacer::new(pace),
            fps: f.fps,
            pace,
        })
    }

    fn on_frame_arrived(&mut self, frame: &mut Frame, control: InternalCaptureControl) -> Result<(), Self::Error> {
        if self.ctl.stop.load(Ordering::Acquire) {
            control.stop();
            return Ok(());
        }
        let level = *self.ctl.level.lock().unwrap();
        if let Some(l) = level {
            self.pacer.set(if l.fps < self.fps { Some(frame_interval(l.fps)) } else { self.pace });
        }
        if !self.pacer.take(Instant::now()) {
            return Ok(());
        }
        let (w, h) = (frame.width(), frame.height());
        // um erro aqui parava a captura em silêncio e o encoder repetia o último quadro para sempre
        let conv = &mut self.conv;
        let nv12 = level.map_or(Ok(()), |l| conv.resize(l)).and_then(|()| conv.convert(frame.as_raw_texture(), w, h));
        let nv12 = match nv12 {
            Ok(t) => t,
            Err(e) => {
                eprintln!("conversão: {e}");
                self.ctl.broken.store(true, Ordering::Release);
                control.stop();
                return Ok(());
            }
        };
        let ts = self.start.elapsed().as_nanos() as i64 / 100;
        match self.tx.try_send(Input { tex: Tex(nv12), ts, size: self.conv.size() }) {
            Ok(()) => {}
            // o encoder está atrasado: este quadro fica de fora (melhor que acumular atraso)
            Err(TrySendError::Full(_)) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
            Err(TrySendError::Disconnected(_)) => control.stop(),
        }
        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        // janela fechada / monitor removido
        if self.json_out {
            say(json!({ "ev": "ended", "reason": "source-closed" }));
        } else {
            eprintln!("ended source-closed");
        }
        self.ctl.stop.store(true, Ordering::Release);
        Ok(())
    }
}

pub(crate) fn parse_source(s: &str) -> Result<(bool, usize), String> {
    let (kind, id) = s.split_once(':').ok_or("fonte inválida")?;
    let id: usize = id.parse().map_err(|_| "fonte inválida")?;
    match kind {
        "window" => Ok((true, id)),
        "screen" => Ok((false, id)),
        _ => Err("fonte inválida".into()),
    }
}

/// áudio do sistema: oc-audio.exe except <pid> → PCM float estéreo 48 kHz → frames de 10 ms para o LiveKit
fn start_audio(cfg: &Config, src: NativeAudioSource, rt: &tokio::runtime::Handle) -> Option<Child> {
    let (pid, exe) = (cfg.audio_except_pid?, cfg.oc_audio.clone()?);
    let mut child = Command::new(exe)
        .args(["apps-except", &pid.to_string()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| say(json!({ "ev": "warn", "message": format!("áudio da live não abriu: {e}") })))
        .ok()?;
    let mut out = child.stdout.take()?;
    let rt = rt.clone();
    std::thread::spawn(move || {
        const SPC: usize = 480; // 10 ms a 48 kHz
        let mut bytes = vec![0u8; SPC * 2 * 4];
        let mut pcm = vec![0i16; SPC * 2];
        loop {
            if out.read_exact(&mut bytes).is_err() {
                return;
            }
            for (i, c) in bytes.chunks_exact(4).enumerate() {
                let f = f32::from_le_bytes([c[0], c[1], c[2], c[3]]).clamp(-1.0, 1.0);
                pcm[i] = (f * i16::MAX as f32) as i16;
            }
            let frame = AudioFrame {
                data: pcm.as_slice().into(),
                sample_rate: 48_000,
                num_channels: 2,
                samples_per_channel: SPC as u32,
            };
            if rt.block_on(src.capture_frame(&frame)).is_err() {
                return;
            }
        }
    });
    Some(child)
}

pub fn run_from_stdin() -> i32 {
    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line).is_err() {
        return 2;
    }
    let cfg: Config = match serde_json::from_str(&line) {
        Ok(c) => c,
        Err(e) => {
            say(json!({ "ev": "error", "message": format!("configuração inválida: {e}") }));
            return 2;
        }
    };
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let code = rt.block_on(run(cfg, rt.handle().clone()));
    rt.shutdown_timeout(Duration::from_secs(2));
    code
}

async fn run(cfg: Config, handle: tokio::runtime::Handle) -> i32 {
    let (is_window, raw) = match parse_source(&cfg.source) {
        Ok(v) => v,
        Err(e) => {
            say(json!({ "ev": "error", "message": e }));
            return 2;
        }
    };
    // ---- sala
    let mut opts = RoomOptions::default();
    opts.auto_subscribe = false;
    let (room, mut events) = match Room::connect(&cfg.url, &cfg.token, opts).await {
        Ok(r) => r,
        Err(e) => {
            say(json!({ "ev": "error", "message": format!("não conectou na sala: {e}") }));
            return 3;
        }
    };
    say(json!({ "ev": "connected" }));

    // ---- vídeo: encoder primeiro (sem encoder de hardware, a live não sai por aqui)
    let video = NativeVideoSource::new_encoded(VideoResolution { width: cfg.width, height: cfg.height });
    let start = Instant::now();
    let adapter = Adapter::new(cfg.width, cfg.height, cfg.fps, cfg.bitrate as u64, start);
    let shared = Arc::new(Shared {
        video: video.clone(),
        start,
        adapter: Mutex::new(adapter),
        target: AtomicU64::new(cfg.bitrate as u64),
        frames: AtomicU64::new(0),
        bytes: AtomicU64::new(0),
        keys: AtomicU64::new(0),
        dropped: Arc::new(AtomicU64::new(0)),
    });
    let mut pipeline = match Pipeline::start(&cfg, is_window, raw, &shared) {
        Ok(p) => p,
        Err(f) => {
            match f.code {
                Some(code) => say(json!({ "ev": "error", "code": code, "message": f.message })),
                None => say(json!({ "ev": "error", "message": f.message })),
            }
            room.close().await.ok();
            return f.exit;
        }
    };
    let encoder_name = pipeline.encoder_name.clone();

    let track = LocalVideoTrack::create_video_track("screen", RtcVideoSource::Native(video));
    let vopts = TrackPublishOptions {
        source: TrackSource::Screenshare,
        video_codec: VideoCodec::H264,
        // o H.264 já vem pronto da placa: o libwebrtc só empacota e envia
        video_encoder: VideoEncoderBackend::PreEncoded,
        simulcast: false,
        video_encoding: Some(VideoEncoding { max_bitrate: cfg.bitrate as u64, max_framerate: cfg.fps as f64 }),
        ..Default::default()
    };
    if let Err(e) = room.local_participant().publish_track(LocalTrack::Video(track), vopts).await {
        say(json!({ "ev": "error", "message": format!("não publicou o vídeo: {e}") }));
        pipeline.stop();
        room.close().await.ok();
        return 6;
    }

    // ---- áudio do sistema
    let mut audio_child = None;
    if cfg.audio_except_pid.is_some() {
        let src = NativeAudioSource::new(
            AudioSourceOptions { echo_cancellation: false, noise_suppression: false, auto_gain_control: false },
            48_000,
            2,
            200,
        );
        let track = LocalAudioTrack::create_audio_track("screen-audio", RtcAudioSource::Native(src.clone()));
        let aopts = TrackPublishOptions {
            source: TrackSource::ScreenshareAudio,
            dtx: false,
            red: false,
            audio_encoding: Some(livekit::options::AudioEncoding { max_bitrate: 128_000 }),
            ..Default::default()
        };
        match room.local_participant().publish_track(LocalTrack::Audio(track), aopts).await {
            Ok(_) => audio_child = start_audio(&cfg, src, &handle),
            Err(e) => say(json!({ "ev": "warn", "message": format!("áudio não publicou: {e}") })),
        }
    }
    say(json!({ "ev": "publishing", "encoder": encoder_name, "audio": audio_child.is_some() }));

    // ---- "stop" no stdin (ou stdin fechado: o app caiu) encerra
    let quit = Arc::new(AtomicBool::new(false));
    let stop_flag = quit.clone();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            match line {
                Ok(l) if l.trim() == "stop" => break,
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        stop_flag.store(true, Ordering::Release);
    });

    // ---- laço: a cada 500 ms vigia a captura e o encoder; a cada 2 s, os números; sala caída ou fim
    let audio_child = Arc::new(Mutex::new(audio_child));
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    let mut last = (shared.frames.load(Ordering::Relaxed), shared.bytes.load(Ordering::Relaxed), Instant::now());
    let mut restarts: Vec<Instant> = Vec::new();
    let reason = loop {
        tokio::select! {
            _ = tick.tick() => {
                // `dead`: nós mesmos paramos e a captura nova não abriu (não é pedido para encerrar)
                if quit.load(Ordering::Acquire) || (!pipeline.dead && pipeline.ctl.stop.load(Ordering::Acquire)) { break "stopped"; }
                // entre uma tentativa que falhou e a próxima, um tempo para a placa ou a tela voltarem
                let waiting = pipeline.dead && restarts.last().is_some_and(|t| t.elapsed() < RETRY_AFTER);
                if !waiting && pipeline.stalled(&shared) {
                    restarts.retain(|t| t.elapsed() < RESTART_WINDOW);
                    if restarts.len() >= RESTART_LIMIT {
                        say(json!({ "ev": "error", "message": "a captura ou o encoder pararam de responder" }));
                        break "stalled";
                    }
                    restarts.push(Instant::now());
                    say(json!({ "ev": "warn", "message": "a transmissão travou, refazendo a captura" }));
                    pipeline.stop();
                    // sem captura nova, a antiga fica parada e tenta de novo daqui a pouco (até o limite)
                    match tokio::task::block_in_place(|| Pipeline::start(&cfg, is_window, raw, &shared)) {
                        Ok(p) => pipeline = p,
                        Err(f) => say(json!({ "ev": "warn", "message": format!("não refez a captura: {}", f.message) })),
                    }
                }
                let dt = last.2.elapsed().as_secs_f64();
                if dt < 1.9 { continue; }
                let (f, b) = (shared.frames.load(Ordering::Relaxed), shared.bytes.load(Ordering::Relaxed));
                let level = shared.adapter.lock().unwrap().level();
                say(json!({
                    "ev": "stats",
                    "fps": ((f - last.0) as f64 / dt * 10.0).round() / 10.0,
                    "kbps": ((b - last.1) as f64 * 8.0 / dt / 1000.0).round(),
                    "keyframes": shared.keys.load(Ordering::Relaxed),
                    "dropped": shared.dropped.load(Ordering::Relaxed),
                    "targetKbps": shared.target.load(Ordering::Relaxed) / 1000,
                    "width": level.width,
                    "height": level.height,
                    "maxFps": level.fps,
                    "restarts": restarts.len(),
                }));
                last = (f, b, Instant::now());
            }
            ev = events.recv() => match ev {
                Some(RoomEvent::Disconnected { .. }) | None => break "disconnected",
                _ => {}
            }
        }
    };
    if let Some(mut c) = audio_child.lock().unwrap().take() {
        drop(c.stdin.take());
        let _ = c.kill();
    }
    pipeline.stop();
    room.close().await.ok();
    say(json!({ "ev": "ended", "reason": reason }));
    0
}

/// sem sinal do encoder por este tempo, ele é dado como travado
const STALL_AFTER: Duration = Duration::from_secs(5);
const RESTART_LIMIT: usize = 3;
const RESTART_WINDOW: Duration = Duration::from_secs(120);
const RETRY_AFTER: Duration = Duration::from_secs(3);

/// o que continua de pé quando a captura e o encoder são refeitos
struct Shared {
    video: NativeVideoSource,
    start: Instant,
    adapter: Mutex<Adapter>,
    /// última banda pedida pelo LiveKit (bps)
    target: AtomicU64,
    frames: AtomicU64,
    bytes: AtomicU64,
    keys: AtomicU64,
    dropped: Arc<AtomicU64>,
}

struct Failure {
    message: String,
    code: Option<&'static str>,
    exit: i32,
}

/// a captura e a thread do encoder
struct Pipeline {
    ctl: Arc<Control>,
    capture: Option<Box<dyn std::any::Any>>,
    encoder: Option<std::thread::JoinHandle<()>>,
    encoder_name: String,
    /// já foi parado: só serve para ser substituído
    dead: bool,
}

impl Pipeline {
    /// encoder morto ou mudo, ou captura quebrada
    fn stalled(&self, shared: &Shared) -> bool {
        if self.dead || self.ctl.broken.load(Ordering::Acquire) {
            return true;
        }
        let beat = self.ctl.beat.load(Ordering::Acquire);
        beat > 0 && shared.start.elapsed().saturating_sub(Duration::from_millis(beat)) > STALL_AFTER
    }

    /// encerra sem esperar para sempre: um encoder travado dentro do driver nunca volta, e a thread dele fica para trás
    fn stop(&mut self) {
        self.dead = true;
        self.ctl.stop.store(true, Ordering::Release);
        drop(self.capture.take());
        if let Some(t) = self.encoder.take() {
            let until = Instant::now() + Duration::from_secs(2);
            while !t.is_finished() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(20));
            }
            if t.is_finished() {
                let _ = t.join();
            }
        }
    }

    fn start(cfg: &Config, is_window: bool, raw: usize, shared: &Arc<Shared>) -> Result<Self, Failure> {
        let fail = |exit, message: String| Failure { message, code: None, exit };
        let ctl = Arc::new(Control::default());
        // a captura já começa no degrau em que a transmissão estava
        let level = shared.adapter.lock().unwrap().level();
        *ctl.level.lock().unwrap() = Some(level);
        let (tx, rx) = sync_channel::<Input>(2);
        let (dev_tx, dev_rx) = sync_channel::<Dev>(1);
        let flags = Flags {
            width: cfg.width,
            height: cfg.height,
            fps: cfg.fps,
            tx,
            ctl: ctl.clone(),
            start: shared.start,
            dev_tx,
            dropped: shared.dropped.clone(),
            json_out: true,
        };
        let (cursor, border, interval) = capture_options(cfg.cursor, cfg.fps);
        macro_rules! settings {
            ($item:expr) => {
                Settings::new(
                    $item,
                    cursor,
                    border,
                    SecondaryWindowSettings::Default,
                    interval,
                    DirtyRegionSettings::Default,
                    ColorFormat::Bgra8,
                    flags,
                )
            };
        }
        // tela inteira sem a borda amarela no Windows 10: Desktop Duplication (se não abrir, WGC)
        let dxgi = if !is_window && crate::dxgi::wanted() {
            crate::dxgi::start(raw, flags.clone(), cfg.cursor)
                .map_err(|e| eprintln!("duplicação indisponível, captura pela WGC: {e}"))
                .ok()
        } else {
            None
        };
        let capture = if let Some(d) = dxgi {
            Ok(Box::new(d) as Box<dyn std::any::Any>)
        } else if is_window {
            Capture::start_free_threaded(settings!(Window::from_raw_hwnd(raw as *mut _)))
                .map(|c| Box::new(c) as Box<dyn std::any::Any>)
                .map_err(|e| format!("{e:?}"))
        } else {
            Capture::start_free_threaded(settings!(Monitor::from_raw_hmonitor(raw as *mut _)))
                .map(|c| Box::new(c) as Box<dyn std::any::Any>)
                .map_err(|e| format!("{e:?}"))
        };
        let capture = capture.map_err(|e| fail(4, format!("captura não começou: {e}")))?;
        let Ok(Dev(device)) = dev_rx.recv_timeout(Duration::from_secs(5)) else {
            return Err(fail(4, "captura sem device".into()));
        };

        let (name_tx, name_rx) = sync_channel::<Result<String, String>>(1);
        let encoder = {
            let (ctl, shared) = (ctl.clone(), shared.clone());
            let gop_sec = 4;
            let max_bps = cfg.bitrate;
            std::thread::spawn(move || encode(device, rx, ctl, shared, max_bps, gop_sec, name_tx))
        };
        let mut pipeline = Self { ctl, capture: Some(capture), encoder: Some(encoder), encoder_name: String::new(), dead: false };
        match name_rx.recv_timeout(Duration::from_secs(10)) {
            Ok(Ok(name)) => {
                pipeline.encoder_name = name;
                Ok(pipeline)
            }
            Ok(Err(message)) => {
                pipeline.stop();
                Err(Failure { message, code: Some("no-hw-encoder"), exit: 5 })
            }
            Err(_) => {
                pipeline.stop();
                Err(fail(5, "encoder não respondeu".into()))
            }
        }
    }
}

/// a thread do encoder: um encoder por degrau, até parar ou quebrar
fn encode(
    device: ID3D11Device,
    rx: Receiver<Input>,
    ctl: Arc<Control>,
    shared: Arc<Shared>,
    max_bps: u32,
    gop_sec: u32,
    name_tx: SyncSender<Result<String, String>>,
) {
    let mut level = shared.adapter.lock().unwrap().level();
    let mut first: Option<Input> = None;
    let mut announced = false;
    loop {
        let bitrate = level.floor_bps().max(shared.target.load(Ordering::Relaxed)).min(max_bps as u64) as u32;
        let enc_cfg = EncConfig { width: level.width, height: level.height, fps: level.fps, bitrate, gop_sec };
        let enc = match Encoder::new(&device, enc_cfg) {
            Ok(e) => e,
            Err(e) => {
                if announced {
                    eprintln!("encoder: {e}");
                    ctl.broken.store(true, Ordering::Release);
                } else {
                    let _ = name_tx.send(Err(format!("{e}")));
                }
                return;
            }
        };
        if !announced {
            announced = true;
            let _ = name_tx.send(Ok(enc.name.clone()));
        }
        let mut asked = bitrate as u64;
        let res = enc.run(&rx, first.take(), &ctl, shared.start, |out| {
            // encoder abandonado (travou e voltou depois): o que sair dele não vai mais para a rede
            if ctl.stop.load(Ordering::Acquire) {
                return;
            }
            shared.frames.fetch_add(1, Ordering::Relaxed);
            shared.bytes.fetch_add(out.data.len() as u64, Ordering::Relaxed);
            if out.key {
                shared.keys.fetch_add(1, Ordering::Relaxed);
            }
            shared.video.capture_encoded_frame(&EncodedVideoFrame {
                codec: EncodedVideoCodec::H264,
                payload: &out.data,
                timestamp_us: out.ts_us,
                frame_type: if out.key { EncodedFrameType::Key } else { EncodedFrameType::Delta },
                resolution: VideoResolution { width: out.width, height: out.height },
                frame_metadata: None,
            });
            // a rede pede quadro-chave (alguém entrou, perdeu pacote) e informa a banda estimada
            if shared.video.take_keyframe_request() {
                ctl.force_key.store(true, Ordering::Release);
            }
            if let Some(rc) = shared.video.take_rate_control_request() {
                shared.target.store(rc.target_bitrate_bps, Ordering::Relaxed);
            }
            let mut adapter = shared.adapter.lock().unwrap();
            let want = adapter.update(shared.target.load(Ordering::Relaxed), Instant::now());
            *ctl.level.lock().unwrap() = Some(adapter.level());
            if want != asked {
                asked = want;
                ctl.bitrate.store(want, Ordering::Release);
            }
        });
        match res {
            Ok(Exit::Resize(input)) => {
                let (width, height, fps) = input.size;
                level = Level { width, height, fps };
                first = Some(input);
            }
            Ok(Exit::Stopped) => return,
            Err(e) => {
                eprintln!("encoder: {e}");
                ctl.broken.store(true, Ordering::Release);
                return;
            }
        }
    }
}
