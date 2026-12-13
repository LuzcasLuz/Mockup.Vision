//! Perceptual OKLCH ambient palette extractor matching the Studio aesthetic.
//! Extracts a rich muted deep tone for the Left panel, a complementary mid-tone for the Right panel,
//! a legible harmonizing tint for the "Mockup Vision" wordmark, and floating control backgrounds.

pub fn extract_ambient_palette(rgba: &[u8], width: usize, height: usize, out_rgb: &mut [u8; 12]) {
    if width == 0 || height == 0 || rgba.len() < 4 {
        // Fallback neutral slate (#414548 / #9A9A9A / #B5B5B5 / #313436)
        *out_rgb = [65, 69, 72, 154, 154, 154, 181, 181, 181, 49, 52, 54];
        return;
    }

    // Sample up to ~4096 pixels uniformly, weighting chromatic pixels slightly higher
    let total = width * height;
    let stride = (total / 4096).max(1);

    // 12 hue buckets + 1 neutral bucket in OKLab space
    let mut bucket_l = [0.0f64; 13];
    let mut bucket_a = [0.0f64; 13];
    let mut bucket_b = [0.0f64; 13];
    let mut bucket_w = [0.0f64; 13];

    let mut idx = 0usize;
    while idx < total {
        let p = idx * 4;
        if rgba[p + 3] > 128 {
            let r = srgb_to_linear(rgba[p] as f64 / 255.0);
            let g = srgb_to_linear(rgba[p + 1] as f64 / 255.0);
            let b = srgb_to_linear(rgba[p + 2] as f64 / 255.0);
            let (l, a, bk) = linear_srgb_to_oklab(r, g, b);
            let chroma = (a * a + bk * bk).sqrt();

            // Skip near-pure white/black extremes for base hue voting
            if l > 0.08 && l < 0.94 {
                let bucket = if chroma < 0.032 {
                    12
                } else {
                    let hue = bk.atan2(a); // -PI..PI
                    let norm = (hue + std::f64::consts::PI) / (2.0 * std::f64::consts::PI);
                    ((norm * 12.0).floor() as usize).min(11)
                };
                // Favor richer scene materials (like terracotta clay) while still respecting neutral scenes (like cardboard/grey wood)
                let weight = if bucket == 12 {
                    0.45
                } else {
                    0.5 + chroma * 11.0
                };
                bucket_l[bucket] += l * weight;
                bucket_a[bucket] += a * weight;
                bucket_b[bucket] += bk * weight;
                bucket_w[bucket] += weight;
            }
        }
        idx += stride;
    }

    let mut best = 12usize;
    let mut best_w = -1.0f64;
    for i in 0..13 {
        if bucket_w[i] > best_w {
            best_w = bucket_w[i];
            best = i;
        }
    }

    let (dom_a, dom_b, dom_c) = if best_w > 0.0 {
        let a = bucket_a[best] / best_w;
        let b = bucket_b[best] / best_w;
        (a, b, (a * a + b * b).sqrt())
    } else {
        (0.0, 0.0, 0.0)
    };

    let (dir_a, dir_b) = if dom_c > 1e-5 {
        (dom_a / dom_c, dom_b / dom_c)
    } else {
        (0.0, 0.0)
    };

    // Match the reference editorial tonal palettes mathematically:
    // Chromatic scene (terracotta #542012 left, #812D16 right, #A7614F wordmark, #491B0E control)
    // Neutral scene (cardboard/wood #383B3E left, #838689 right, #A8ABAE wordmark, #2C2E30 control)
    let chrom_t = ((dom_c - 0.018) / 0.055).clamp(0.0, 1.0);
    let base_c = if chrom_t > 0.0 {
        (dom_c * 1.05).clamp(0.085, 0.138) * chrom_t + dom_c * 0.35 * (1.0 - chrom_t)
    } else {
        dom_c * 0.35
    };

    let left_c = base_c * 0.76;
    let left_l = 0.355 + (0.305 - 0.355) * chrom_t;

    let right_c = base_c * 1.0;
    let right_l = 0.615 + (0.430 - 0.615) * chrom_t;

    let mark_c = base_c * 0.68;
    let mark_l = 0.710 + (0.575 - 0.710) * chrom_t;

    let ctrl_c = base_c * 0.70;
    let ctrl_l = 0.285 + (0.268 - 0.285) * chrom_t;

    let left_rgb = oklab_to_srgb8(left_l, dir_a * left_c, dir_b * left_c);
    let right_rgb = oklab_to_srgb8(right_l, dir_a * right_c, dir_b * right_c);
    let mark_rgb = oklab_to_srgb8(mark_l, dir_a * mark_c, dir_b * mark_c);
    let ctrl_rgb = oklab_to_srgb8(ctrl_l, dir_a * ctrl_c, dir_b * ctrl_c);

    out_rgb[0..3].copy_from_slice(&left_rgb);
    out_rgb[3..6].copy_from_slice(&right_rgb);
    out_rgb[6..9].copy_from_slice(&mark_rgb);
    out_rgb[9..12].copy_from_slice(&ctrl_rgb);
}

#[inline]
fn srgb_to_linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

#[inline]
fn linear_to_srgb(c: f64) -> f64 {
    let c = c.clamp(0.0, 1.0);
    if c <= 0.0031308 {
        12.92 * c
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

fn linear_srgb_to_oklab(r: f64, g: f64, b: f64) -> (f64, f64, f64) {
    let l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b).cbrt();
    let m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b).cbrt();
    let s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b).cbrt();
    (
        0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    )
}

fn oklab_to_srgb8(l: f64, a: f64, b: f64) -> [u8; 3] {
    let l_ = l + 0.3963377774 * a + 0.2158037573 * b;
    let m_ = l - 0.1055613458 * a - 0.0638541728 * b;
    let s_ = l - 0.0894841775 * a - 1.2914855480 * b;

    let l3 = l_ * l_ * l_;
    let m3 = m_ * m_ * m_;
    let s3 = s_ * s_ * s_;

    let r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
    let g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
    let bl = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;

    [
        (linear_to_srgb(r) * 255.0).round().clamp(0.0, 255.0) as u8,
        (linear_to_srgb(g) * 255.0).round().clamp(0.0, 255.0) as u8,
        (linear_to_srgb(bl) * 255.0).round().clamp(0.0, 255.0) as u8,
    ]
}
