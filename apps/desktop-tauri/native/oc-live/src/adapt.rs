//! Degraus da transmissão quando a banda de envio cai. O encoder de hardware não consegue descer abaixo de um certo
//! número de bits por pixel: pedir 500 kb/s em 1080p60 fazia ele mandar vários Mb/s assim mesmo, o enlace perdia
//! pacotes, a estimativa do LiveKit desabava e o controle de taxa do encoder ficava "devendo" bits por dezenas de
//! segundos depois que a rede voltava. Aqui, abaixo do piso, primeiro caem os quadros por segundo e depois a
//! resolução, e o encoder nunca recebe um pedido menor que o piso do degrau. Trocar de degrau recria o encoder, o que
//! também zera a dívida.

use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Level {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

impl Level {
    /// menor bitrate (bps) com que este degrau ainda é pedido ao encoder
    pub fn floor_bps(&self) -> u64 {
        self.width as u64 * self.height as u64 * self.fps as u64 * 35 / 1000
    }
}

/// logo depois de publicar a estimativa de banda ainda está subindo: não desce de degrau
const WARMUP: Duration = Duration::from_secs(5);
const DOWN_AFTER: Duration = Duration::from_millis(1500);
const UP_AFTER: Duration = Duration::from_secs(5);

/// do pedido pelo usuário (primeiro) ao mais leve: mesmo tamanho a 30 fps, depois 720p e 540p a 30
pub fn ladder(width: u32, height: u32, fps: u32) -> Vec<Level> {
    let low = fps.min(30);
    let mut out = vec![Level { width, height, fps }];
    if low < fps {
        out.push(Level { width, height, fps: low });
    }
    for h in [720u32, 540] {
        if h < height {
            let w = ((width as u64 * h as u64 / height as u64) as u32) & !1;
            out.push(Level { width: w, height: h, fps: low });
        }
    }
    out
}

pub struct Adapter {
    levels: Vec<Level>,
    index: usize,
    max_bps: u64,
    started: Instant,
    below: Option<Instant>,
    above: Option<Instant>,
}

impl Adapter {
    pub fn new(width: u32, height: u32, fps: u32, max_bps: u64, now: Instant) -> Self {
        Self { levels: ladder(width, height, fps), index: 0, max_bps, started: now, below: None, above: None }
    }

    pub fn level(&self) -> Level {
        self.levels[self.index]
    }

    /// recebe a banda estimada agora e devolve o bitrate a pedir ao encoder (o degrau está em `level`)
    pub fn update(&mut self, target_bps: u64, now: Instant) -> u64 {
        let short = target_bps < self.level().floor_bps() * 9 / 10;
        // para voltar, sobra de 20% sobre o piso de cima (ou quase o teto, quando o teto escolhido fica perto do piso)
        let spare = self.index > 0 && {
            let up = self.levels[self.index - 1].floor_bps();
            target_bps >= up && target_bps >= (up * 6 / 5).min(self.max_bps * 19 / 20)
        };
        if short && self.index + 1 < self.levels.len() && now.duration_since(self.started) >= WARMUP {
            if now.duration_since(*self.below.get_or_insert(now)) >= DOWN_AFTER {
                // direto para o primeiro degrau que cabe (ou o último)
                let fits = self.levels.iter().position(|l| target_bps >= l.floor_bps());
                self.index = fits.unwrap_or(self.levels.len() - 1).max(self.index + 1);
                self.below = None;
            }
        } else {
            self.below = None;
        }
        if spare {
            if now.duration_since(*self.above.get_or_insert(now)) >= UP_AFTER {
                self.index -= 1;
                self.above = None;
            }
        } else {
            self.above = None;
        }
        target_bps.max(self.level().floor_bps()).min(self.max_bps)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(a: &mut Adapter, target: u64, from: Instant, secs: u64) -> (u64, Instant) {
        let mut bps = 0;
        let mut t = from;
        for _ in 0..secs * 4 {
            t += Duration::from_millis(250);
            bps = a.update(target, t);
        }
        (bps, t)
    }

    #[test]
    fn degraus_de_1080p60() {
        let l = ladder(1920, 1080, 60);
        let sizes: Vec<_> = l.iter().map(|l| (l.width, l.height, l.fps)).collect();
        assert_eq!(sizes, [(1920, 1080, 60), (1920, 1080, 30), (1280, 720, 30), (960, 540, 30)]);
        assert_eq!(ladder(1280, 720, 30).len(), 2);
    }

    #[test]
    fn desce_quando_falta_banda_e_volta_quando_sobra() {
        let t0 = Instant::now();
        let mut a = Adapter::new(1920, 1080, 60, 12_000_000, t0);
        let (bps, t) = run(&mut a, 12_000_000, t0, 10);
        assert_eq!((bps, a.level().height, a.level().fps), (12_000_000, 1080, 60));

        let (bps, t) = run(&mut a, 300_000, t, 3);
        assert_eq!((a.level().height, a.level().fps), (540, 30));
        assert_eq!(bps, a.level().floor_bps(), "nunca pede menos que o piso do degrau");

        let (_, _) = run(&mut a, 12_000_000, t, 20);
        assert_eq!((a.level().height, a.level().fps), (1080, 60));
    }

    #[test]
    fn oscilacao_curta_nao_muda_o_degrau() {
        let t0 = Instant::now();
        let mut a = Adapter::new(1920, 1080, 60, 12_000_000, t0);
        let (_, t) = run(&mut a, 12_000_000, t0, 10);
        let (_, t) = run(&mut a, 1_000_000, t, 1);
        run(&mut a, 12_000_000, t, 1);
        assert_eq!(a.level().height, 1080);
        assert_eq!(a.level().fps, 60);
    }

    #[test]
    fn nao_desce_enquanto_a_estimativa_ainda_sobe() {
        let t0 = Instant::now();
        let mut a = Adapter::new(1920, 1080, 60, 12_000_000, t0);
        run(&mut a, 1_000_000, t0, 4);
        assert_eq!(a.level().fps, 60);
    }

    #[test]
    fn respeita_o_teto_escolhido_abaixo_do_piso() {
        let t0 = Instant::now();
        let mut a = Adapter::new(1920, 1080, 60, 3_000_000, t0);
        let (bps, t) = run(&mut a, 3_000_000, t0, 10);
        assert!(bps <= 3_000_000);
        let (_, _) = run(&mut a, 3_000_000, t, 20);
        assert_eq!((a.level().height, a.level().fps), (1080, 30), "não fica indo e voltando");
    }
}
