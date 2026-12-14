//! Fast edge-aware Guided Filter (He et al. 2013) for upsampling 2K segmentation masks
//! to pixel-locked 4K/8K edges, plus photo-anchored intrinsic decomposition separating
//! real diffuse illumination, master-photo micro-texture, and optical specular reflections.

/// Soften the inside tips of stair steps in the union of the printable faces.
/// No expansion into gaps or occluders. Fractional source coverage is retained.
/// Changes stay above the 128 cutoff, so this is safe to run in place.
pub fn refine_surface_alpha(alpha: &mut [u8], width: usize) {
    if width < 3 || alpha.len() / width < 3 {
        return;
    }
    for y in 1..alpha.len() / width - 1 {
        for x in 1..width - 1 {
            let i = y * width + x;
            if alpha[i] != 255 {
                continue;
            }
            let left = alpha[i - 1] >= 128;
            let right = alpha[i + 1] >= 128;
            let up = alpha[i - width] >= 128;
            let down = alpha[i + width] >= 128;
            // A step has two adjacent exposed sides. Keep straight edges,
            // one-pixel lines and interiors (including face seams) unchanged.
            if left == right || up == down {
                continue;
            }
            let (a, b) = if left == up {
                (i - width + 1, i + width - 1)
            } else {
                (i - width - 1, i + width + 1)
            };
            // A square corner has no continuation along either diagonal.
            // Each continuation trims a small triangle from the pixel.
            let steps = u8::from(alpha[a] >= 128) + u8::from(alpha[b] >= 128);
            alpha[i] = 255 - 32 * steps;
        }
    }
}

#[cfg(test)]
mod coverage_tests {
    use super::refine_surface_alpha;

    #[test]
    fn smooth_steps_without_moving_the_contour() {
        let mut alpha = [0u8; 49];
        for y in 0..7 {
            for x in y..7 {
                alpha[y * 7 + x] = 255;
            }
        }
        alpha[8] = 174;
        let source = alpha;
        refine_surface_alpha(&mut alpha, 7);
        assert_eq!(alpha[8], 174);
        assert_eq!(alpha[24], 191);
        assert_eq!(alpha[25], 255);
        assert_eq!(alpha.map(|v| v >= 128), source.map(|v| v >= 128));
        assert_eq!(alpha[0], 255);
    }

    #[test]
    fn preserve_corners_holes_and_thin_lines() {
        let mut alpha = [0u8; 81];
        for y in 1..6 {
            alpha[y * 9 + 1..y * 9 + 8].fill(255);
        }
        alpha[3 * 9 + 4] = 0;
        alpha[64..71].fill(255);
        let source = alpha;
        refine_surface_alpha(&mut alpha, 9);
        assert_eq!(alpha, source);
    }
}

/// Upsamples a low-resolution binary/label mask for `surface_id` (0 = all non-zero surfaces)
/// to match `(gw, gh)` using a fast O(N) Guided Filter guided by the master photo luminance.
pub fn guided_upsample_alpha(
    guide_rgba: &[u8],
    gw: usize,
    gh: usize,
    low_label: &[u8],
    lw: usize,
    lh: usize,
    surface_id: u8,
    radius: usize,
    eps: f32,
    out_alpha: &mut [u8],
) {
    let n = gw * gh;
    if n == 0 || lw == 0 || lh == 0 || guide_rgba.len() < n * 4 || out_alpha.len() < n {
        return;
    }

    let mut guide = vec![0.0f32; n];
    let mut p_in = vec![0.0f32; n];

    let sx_scale = lw as f32 / gw as f32;
    let sy_scale = lh as f32 / gh as f32;

    for y in 0..gh {
        let fy = ((y as f32 + 0.5) * sy_scale - 0.5).clamp(0.0, (lh - 1) as f32);
        let y0 = fy.floor() as usize;
        let y1 = (y0 + 1).min(lh - 1);
        let ty = fy - y0 as f32;

        for x in 0..gw {
            let idx = y * gw + x;
            let gp = idx * 4;
            guide[idx] = (0.299 * guide_rgba[gp] as f32
                + 0.587 * guide_rgba[gp + 1] as f32
                + 0.114 * guide_rgba[gp + 2] as f32)
                / 255.0;

            let fx = ((x as f32 + 0.5) * sx_scale - 0.5).clamp(0.0, (lw - 1) as f32);
            let x0 = fx.floor() as usize;
            let x1 = (x0 + 1).min(lw - 1);
            let tx = fx - x0 as f32;

            let m00 = match_label(low_label[y0 * lw + x0], surface_id);
            let m10 = match_label(low_label[y0 * lw + x1], surface_id);
            let m01 = match_label(low_label[y1 * lw + x0], surface_id);
            let m11 = match_label(low_label[y1 * lw + x1], surface_id);

            p_in[idx] = (m00 * (1.0 - tx) + m10 * tx) * (1.0 - ty)
                + (m01 * (1.0 - tx) + m11 * tx) * ty;
        }
    }

    let r = radius.clamp(1, 24);
    let mean_i = box_filter(&guide, gw, gh, r);
    let mean_p = box_filter(&p_in, gw, gh, r);

    let mut ii = vec![0.0f32; n];
    let mut ip = vec![0.0f32; n];
    for i in 0..n {
        ii[i] = guide[i] * guide[i];
        ip[i] = guide[i] * p_in[i];
    }

    let mean_ii = box_filter(&ii, gw, gh, r);
    let mean_ip = box_filter(&ip, gw, gh, r);

    let mut a = vec![0.0f32; n];
    let mut b = vec![0.0f32; n];
    let eps_safe = eps.max(1e-5);
    for i in 0..n {
        let var_i = (mean_ii[i] - mean_i[i] * mean_i[i]).max(0.0);
        let cov_ip = mean_ip[i] - mean_i[i] * mean_p[i];
        let ai = cov_ip / (var_i + eps_safe);
        a[i] = ai;
        b[i] = mean_p[i] - ai * mean_i[i];
    }

    let mean_a = box_filter(&a, gw, gh, r);
    let mean_b = box_filter(&b, gw, gh, r);

    for i in 0..n {
        let q = (mean_a[i] * guide[i] + mean_b[i]).clamp(0.0, 1.0);
        let sharp = smoothstep(0.12, 0.88, q);
        out_alpha[i] = (sharp * 255.0).round() as u8;
    }
}

/// Photo-anchored intrinsic separation into:
/// - `out_shading`: Chromaticity-preserving macro illumination from `white_rgba` fused with
///   pixel-locked real high-frequency micro-texture (paper tooth, kraft pulp fibers, cotton weave,
///   surface pores) extracted directly from `master_rgba` (with graphic-edge guard so erased logos
///   on pre-printed photos never ghost back in).
/// - `out_reflection`: True scene-derived specular reflections & glare from `black_rgba` (with
///   adaptive 4th-percentile dark-floor removal to eliminate milky grey VAE haze) merged with real
///   specular highlight glints directly from `master_rgba`. For matte surfaces without a black plate,
///   extracts authentic sunlit micro-fiber grazing sheen directly from `master_rgba`.
pub fn decompose_intrinsic_layers(
    master_rgba: &[u8],
    has_master: bool,
    white_rgba: &[u8],
    black_rgba: &[u8],
    has_black: bool,
    mask_alpha: &[u8],
    width: usize,
    height: usize,
    out_shading: &mut [u8],
    out_reflection: &mut [u8],
) {
    let total = width * height;
    if total == 0
        || white_rgba.len() < total * 4
        || mask_alpha.len() < total
        || out_shading.len() < total * 4
        || out_reflection.len() < total * 4
    {
        return;
    }

    let use_master = has_master && master_rgba.len() >= total * 4;
    let use_black = has_black && black_rgba.len() >= total * 4;

    // 1. Measure adaptive 4th-percentile dark floor on `black_rgba` inside the mask so
    //    VAE dark-grey lift (~8..22) is removed cleanly without killing real Fresnel sheen.
    let mut floor_r = 6.0f32;
    let mut floor_g = 6.0f32;
    let mut floor_b = 6.0f32;
    if use_black {
        let mut hr = [0u32; 256];
        let mut hg = [0u32; 256];
        let mut hb = [0u32; 256];
        let mut cnt = 0u32;
        for i in 0..total {
            if mask_alpha[i] < 128 {
                continue;
            }
            let p = i * 4;
            hr[black_rgba[p] as usize] += 1;
            hg[black_rgba[p + 1] as usize] += 1;
            hb[black_rgba[p + 2] as usize] += 1;
            cnt += 1;
        }
        if cnt > 32 {
            let p04_r = percentile_from_hist(&hr, cnt, 0.04);
            let p04_g = percentile_from_hist(&hg, cnt, 0.04);
            let p04_b = percentile_from_hist(&hb, cnt, 0.04);
            floor_r = (p04_r.min(26.0) * 0.80).max(4.0);
            floor_g = (p04_g.min(26.0) * 0.80).max(4.0);
            floor_b = (p04_b.min(26.0) * 0.80).max(4.0);
        }
    }

    // 2. Build diffuse luminance & master luminance buffers + 96th/88th percentile histograms
    let mut white_lum = vec![0.0f32; total];
    let mut master_lum = vec![0.0f32; total];
    let mut diff_hist = [0u32; 256];
    let mut master_hist = [0u32; 256];
    let mut masked_count = 0u32;

    for i in 0..total {
        let p = i * 4;
        let wr = white_rgba[p] as f32;
        let wg = white_rgba[p + 1] as f32;
        let wb = white_rgba[p + 2] as f32;

        let (dr, dg, db) = if use_black {
            let br = (black_rgba[p] as f32 - floor_r).max(0.0);
            let bg = (black_rgba[p + 1] as f32 - floor_g).max(0.0);
            let bb = (black_rgba[p + 2] as f32 - floor_b).max(0.0);
            ((wr - br).max(0.0), (wg - bg).max(0.0), (wb - bb).max(0.0))
        } else {
            (wr, wg, wb)
        };

        let wl = (0.299 * dr + 0.587 * dg + 0.114 * db) / 255.0;
        white_lum[i] = wl;

        let ml = if use_master {
            (0.299 * master_rgba[p] as f32
                + 0.587 * master_rgba[p + 1] as f32
                + 0.114 * master_rgba[p + 2] as f32)
                / 255.0
        } else {
            wl
        };
        master_lum[i] = ml;

        if mask_alpha[i] >= 128 {
            let dbin = (wl * 255.0).round().clamp(0.0, 255.0) as usize;
            let mbin = (ml * 255.0).round().clamp(0.0, 255.0) as usize;
            diff_hist[dbin] += 1;
            master_hist[mbin] += 1;
            masked_count += 1;
        }
    }

    let p96_diff = if masked_count > 16 {
        percentile_from_hist(&diff_hist, masked_count, 0.96).max(105.0)
    } else {
        235.0
    };
    let p88_master = if masked_count > 16 {
        (percentile_from_hist(&master_hist, masked_count, 0.88) / 255.0).clamp(0.35, 0.96)
    } else {
        0.86
    };
    let p93_master = if masked_count > 16 {
        (percentile_from_hist(&master_hist, masked_count, 0.93) / 255.0).clamp(0.45, 0.98)
    } else {
        0.92
    };

    // Normalize sunlit highlights to clean bright white (~0.98) while preserving true shadow depth & RGB light warmth
    let norm_gain = (250.0 / p96_diff).clamp(0.92, 1.90);

    // 3. Multi-scale frequency separation directly from the REAL master photo (O(N) box filters)
    //    so razor-sharp paper fibers, kraft flecks, fabric twill weave, and glaze highlights come
    //    directly from the real photograph (NEVER blurred out by AI VAE re-encoding!).
    let fine_r = ((width.max(height) as f32 * 0.0028).round() as usize).clamp(2, 5);
    let med_r = ((width.max(height) as f32 * 0.011).round() as usize).clamp(6, 16);

    let master_blur_fine = box_filter(&master_lum, width, height, fine_r);
    let master_blur_med = box_filter(&master_lum, width, height, med_r);
    let white_blur_fine = box_filter(&white_lum, width, height, fine_r);
    let white_blur_med = box_filter(&white_lum, width, height, med_r);

    let refl_norm_r = 255.0 / (255.0 - floor_r).max(180.0);
    let refl_norm_g = 255.0 / (255.0 - floor_g).max(180.0);
    let refl_norm_b = 255.0 / (255.0 - floor_b).max(180.0);

    // 1px inward morphological erosion on the reflection gate only so bright metallic bezels
    // or Dynamic Island rims immediately adjacent to the screen never leak a 1px white halo
    // into `out_reflection` while keeping the entire inner glass reflection 100% crisp.
    let mut refl_gate = vec![0.0f32; total];
    for y in 0..height {
        let y0 = y.saturating_sub(1);
        let y1 = (y + 1).min(height - 1);
        for x in 0..width {
            let x0 = x.saturating_sub(1);
            let x1 = (x + 1).min(width - 1);
            let mut m = mask_alpha[y * width + x];
            m = m.min(mask_alpha[y0 * width + x]);
            m = m.min(mask_alpha[y1 * width + x]);
            m = m.min(mask_alpha[y * width + x0]);
            m = m.min(mask_alpha[y * width + x1]);
            m = m.min(mask_alpha[y0 * width + x0]);
            m = m.min(mask_alpha[y0 * width + x1]);
            m = m.min(mask_alpha[y1 * width + x0]);
            m = m.min(mask_alpha[y1 * width + x1]);
            refl_gate[y * width + x] = smoothstep(0.18, 0.92, m as f32 / 255.0);
        }
    }

    for i in 0..total {
        let p = i * 4;
        let wr = white_rgba[p] as f32;
        let wg = white_rgba[p + 1] as f32;
        let wb = white_rgba[p + 2] as f32;
        let mask_f = mask_alpha[i] as f32 / 255.0;
        let rgate = refl_gate[i];

        let ml = master_lum[i];
        let m_fine = master_blur_fine[i];
        let m_med = master_blur_med[i];
        let wl = white_lum[i];
        let w_fine = white_blur_fine[i];
        let w_med = white_blur_med[i];

        // Edge-guarded real master micro-texture transfer:
        // Restores fine paper/kraft/cotton/metal micro-grain from the real photo while rejecting
        // high-contrast printed graphics that Nano Banana 3 removed from `white_rgba`.
        let tex_boost = if use_master {
            let delta_m = (ml - m_med).abs();
            let delta_w = (wl - w_med).abs();
            let graphic_step = (delta_m - delta_w).max(0.0);
            let edge_guard = 1.0 - smoothstep(0.075, 0.21, graphic_step);

            let m_ratio = (ml + 0.04) / (m_fine + 0.04);
            let w_ratio = (wl + 0.04) / (w_fine + 0.04);
            let raw_transfer = (m_ratio / w_ratio.max(0.30)).clamp(0.76, 1.28);
            // Only transfer real micro-texture inside the surface mask
            1.0 + (raw_transfer - 1.0) * edge_guard * mask_f
        } else {
            1.0
        };

        if use_black {
            let br_raw = (black_rgba[p] as f32 - floor_r).max(0.0);
            let bg_raw = (black_rgba[p + 1] as f32 - floor_g).max(0.0);
            let bb_raw = (black_rgba[p + 2] as f32 - floor_b).max(0.0);

            let mut rr = (br_raw * refl_norm_r).clamp(0.0, 255.0);
            let mut rg = (bg_raw * refl_norm_g).clamp(0.0, 255.0);
            let mut rb = (bb_raw * refl_norm_b).clamp(0.0, 255.0);

            // Merge crisp real specular glint peaks directly from the original master photograph
            // (so sharp real window/light glints in the photo stay 100% pixel-locked!)
            if use_master && ml > p93_master {
                let local_pop = (ml - m_med).max(0.0);
                let glint = (((ml - p93_master) / (1.0 - p93_master).max(0.05)).clamp(0.0, 1.0)
                    * 0.55
                    + (local_pop * 2.2).clamp(0.0, 0.65))
                    .clamp(0.0, 1.0);
                if glint > 0.01 {
                    let mr = master_rgba[p] as f32 * glint;
                    let mg = master_rgba[p + 1] as f32 * glint;
                    let mb = master_rgba[p + 2] as f32 * glint;
                    rr = rr.max(mr);
                    rg = rg.max(mg);
                    rb = rb.max(mb);
                }
            }

            // Cleanly gate reflection inside eroded interior so metallic bezels / cutouts never halo
            out_reflection[p] = (rr * rgate).round().clamp(0.0, 255.0) as u8;
            out_reflection[p + 1] = (rg * rgate).round().clamp(0.0, 255.0) as u8;
            out_reflection[p + 2] = (rb * rgate).round().clamp(0.0, 255.0) as u8;
            out_reflection[p + 3] = 255;

            // Diffuse illumination + real master micro-texture
            let sr = ((wr - br_raw).max(0.0) * norm_gain * tex_boost).clamp(0.0, 255.0);
            let sg = ((wg - bg_raw).max(0.0) * norm_gain * tex_boost).clamp(0.0, 255.0);
            let sb = ((wb - bb_raw).max(0.0) * norm_gain * tex_boost).clamp(0.0, 255.0);
            out_shading[p] = sr.round() as u8;
            out_shading[p + 1] = sg.round() as u8;
            out_shading[p + 2] = sb.round() as u8;
            out_shading[p + 3] = 255;
        } else {
            // Diffuse illumination + real master photo micro-texture (paper tooth, kraft flecks, weave)
            let sr = (wr * norm_gain * tex_boost).clamp(0.0, 255.0);
            let sg = (wg * norm_gain * tex_boost).clamp(0.0, 255.0);
            let sb = (wb * norm_gain * tex_boost).clamp(0.0, 255.0);
            out_shading[p] = sr.round() as u8;
            out_shading[p + 1] = sg.round() as u8;
            out_shading[p + 2] = sb.round() as u8;
            out_shading[p + 3] = 255;

            // Authentic photo-derived grazing highlight sheen & sunlit fiber crests (ZERO synthetic stripes!)
            let src_r = if use_master { master_rgba[p] as f32 } else { wr };
            let src_g = if use_master { master_rgba[p + 1] as f32 } else { wg };
            let src_b = if use_master { master_rgba[p + 2] as f32 } else { wb };

            let macro_sheen = ((ml - p88_master) / (1.0 - p88_master).max(0.08)).clamp(0.0, 1.0) * 0.24;
            let crest_glint = (ml - m_fine).max(0.0) * smoothstep(0.55, 0.92, ml) * 1.85;
            let sheen = ((macro_sheen + crest_glint).clamp(0.0, 0.72)) * rgate;

            // Keep the real scene's warm/cool highlight color tint
            let inv_l = 1.0 / ml.max(0.18);
            let tint_r = (src_r / 255.0 * inv_l).clamp(0.78, 1.18);
            let tint_g = (src_g / 255.0 * inv_l).clamp(0.78, 1.18);
            let tint_b = (src_b / 255.0 * inv_l).clamp(0.78, 1.18);

            out_reflection[p] = (sheen * tint_r * 255.0).round().clamp(0.0, 255.0) as u8;
            out_reflection[p + 1] = (sheen * tint_g * 255.0).round().clamp(0.0, 255.0) as u8;
            out_reflection[p + 2] = (sheen * tint_b * 255.0).round().clamp(0.0, 255.0) as u8;
            out_reflection[p + 3] = 255;
        }
    }
}

fn percentile_from_hist(hist: &[u32; 256], total: u32, q: f32) -> f32 {
    let target = ((total as f32) * q.clamp(0.0, 1.0)) as u32;
    let mut acc = 0u32;
    for (bin, &cnt) in hist.iter().enumerate() {
        acc += cnt;
        if acc >= target {
            return bin as f32;
        }
    }
    255.0
}

#[inline]
fn match_label(v: u8, target: u8) -> f32 {
    if target == 0 {
        if v > 0 { 1.0 } else { 0.0 }
    } else if v == target {
        1.0
    } else {
        0.0
    }
}

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Fast separable O(N) box filter (horizontal pass + vertical pass using sliding sum).
fn box_filter(src: &[f32], w: usize, h: usize, r: usize) -> Vec<f32> {
    let mut tmp = vec![0.0f32; w * h];
    let mut dst = vec![0.0f32; w * h];

    for y in 0..h {
        let row = y * w;
        let mut sum = 0.0f32;
        let mut cnt = 0usize;
        for x in 0..=r.min(w - 1) {
            sum += src[row + x];
            cnt += 1;
        }
        for x in 0..w {
            tmp[row + x] = sum / cnt.max(1) as f32;
            let add_x = x + r + 1;
            if add_x < w {
                sum += src[row + add_x];
                cnt += 1;
            }
            if x >= r {
                sum -= src[row + x - r];
                cnt -= 1;
            }
        }
    }

    for x in 0..w {
        let mut sum = 0.0f32;
        let mut cnt = 0usize;
        for y in 0..=r.min(h - 1) {
            sum += tmp[y * w + x];
            cnt += 1;
        }
        for y in 0..h {
            dst[y * w + x] = sum / cnt.max(1) as f32;
            let add_y = y + r + 1;
            if add_y < h {
                sum += tmp[add_y * w + x];
                cnt += 1;
            }
            if y >= r {
                sum -= tmp[(y - r) * w + x];
                cnt -= 1;
            }
        }
    }

    dst
}
