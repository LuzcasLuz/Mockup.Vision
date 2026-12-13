//! Decodes pixel-aligned RGB / Binary segmentation maps from Nano Banana 3 into
//! clean per-surface label maps, aligns them to the master photograph via edge cross-correlation,
//! snaps missing bright/uniform surface edges (eliminating leftover white bottom strips!),
//! and extracts circumscribed quad corners & 3D face normals.

use crate::geometry::extract_quad_corners;

/// Decodes segmentation mask + performs photo-guided alignment & bounded edge-snap refinement.
/// Each decoded surface writes 16 floats to `out_surfaces`:
/// [0] surface_id (1..=max_surfaces)
/// [1] pixel_area_ratio (0..1)
/// [2..6] bbox_min_x, bbox_min_y, bbox_max_x, bbox_max_y (normalized 0..1)
/// [6..14] tl_x, tl_y, tr_x, tr_y, br_x, br_y, bl_x, bl_y (normalized 0..1)
/// [14] estimated_aspect (width / height)
/// [15] reserved (0.0)
pub fn decode_segmentation(
    mask_rgba: &[u8],
    guide_rgba: Option<&[u8]>,
    width: usize,
    height: usize,
    max_surfaces: usize,
    out_surfaces: &mut [f32],
    out_label_map: &mut [u8],
) -> usize {
    let total = width * height;
    if total == 0 || mask_rgba.len() < total * 4 || out_label_map.len() < total {
        return 0;
    }

    let max_s = max_surfaces.clamp(1, 6);

    // Pass 1: Robust HSV + Binary classification (handles both #FFFFFF binary masks & RGB multi-face contracts,
    // even when Nano Banana 3 adds slight shadow/tint near bottom edges!)
    let mut raw_labels = vec![0u8; total];

    for i in 0..total {
        let p = i * 4;
        let r = mask_rgba[p] as f32;
        let g = mask_rgba[p + 1] as f32;
        let b = mask_rgba[p + 2] as f32;
        let a = mask_rgba[p + 3];

        let max_c = r.max(g).max(b);
        let min_c = r.min(g).min(b);
        if a < 64 || max_c < 48.0 {
            continue;
        }

        if max_s == 1 {
            // Single-surface binary contract (#FFFFFF or #FF0000 on #000000):
            // Accept any bright non-black pixel (threshold 65 handles soft/shaded bottom edges cleanly)
            if max_c >= 65.0 {
                raw_labels[i] = 1;
            }
            continue;
        }

        // Multi-surface RGB contract using robust HSV hue sectors
        let delta = max_c - min_c;
        if delta < 28.0 {
            // Neutral bright white fallback -> surface 1
            if max_c > 140.0 {
                raw_labels[i] = 1;
            }
            continue;
        }

        let mut hue = if (max_c - r).abs() < 1e-3 {
            60.0 * (((g - b) / delta) % 6.0)
        } else if (max_c - g).abs() < 1e-3 {
            60.0 * (((b - r) / delta) + 2.0)
        } else {
            60.0 * (((r - g) / delta) + 4.0)
        };
        if hue < 0.0 {
            hue += 360.0;
        }

        // Map hue angles cleanly to 6 contract colors:
        // 1=Red (0°), 2=Green (120°), 3=Blue (240°), 4=Yellow (60°), 5=Cyan (180°), 6=Magenta (300°)
        let id: u8 = if hue < 32.0 || hue >= 328.0 {
            1
        } else if hue >= 32.0 && hue < 85.0 {
            if max_s >= 4 { 4 } else { 1 }
        } else if hue >= 85.0 && hue < 152.0 {
            2
        } else if hue >= 152.0 && hue < 208.0 {
            if max_s >= 5 { 5 } else { 2 }
        } else if hue >= 208.0 && hue < 272.0 {
            3
        } else if max_s >= 6 {
            6
        } else {
            3
        };

        if (id as usize) <= max_s {
            raw_labels[i] = id;
        }
    }

    // Pass 2: 3x3 majority denoise + small speckle removal
    out_label_map.fill(0);
    for y in 1..(height.saturating_sub(1)) {
        for x in 1..(width.saturating_sub(1)) {
            let idx = y * width + x;
            let center = raw_labels[idx];
            if center == 0 {
                let mut votes = [0u8; 7];
                for dy in -1isize..=1 {
                    for dx in -1isize..=1 {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        let n = raw_labels
                            [((y as isize + dy) as usize) * width + ((x as isize + dx) as usize)];
                        if n > 0 {
                            votes[n as usize] += 1;
                        }
                    }
                }
                for s in 1..=max_s {
                    if votes[s] >= 5 {
                        out_label_map[idx] = s as u8;
                        break;
                    }
                }
            } else {
                let mut same = 0u8;
                for dy in -1isize..=1 {
                    for dx in -1isize..=1 {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        let n = raw_labels
                            [((y as isize + dy) as usize) * width + ((x as isize + dx) as usize)];
                        if n == center {
                            same += 1;
                        }
                    }
                }
                if same >= 2 {
                    out_label_map[idx] = center;
                }
            }
        }
    }

    remove_small_components(out_label_map, width, height);

    // Pass 2.5: Photo-guided sub-pixel shift registration + bounded edge-snap!
    // Eliminates BOTH tiny global translation drift from Nano Banana 3 AND leftover white edge strips!
    if let Some(guide) = guide_rgba {
        if guide.len() >= total * 4 {
            align_labels_to_photo_edges(out_label_map, guide, width, height);
            snap_mask_edges_to_photo(out_label_map, guide, width, height, max_s);
        }
    }

    remove_small_components(out_label_map, width, height);

    // Pass 3: Collect boundary points, bounding boxes & compact surface indices
    // Low 0.12% threshold preserves narrow box side walls & book spines while rejecting noise speckles
    let min_area = ((total as f32) * 0.0012).max(48.0) as usize;
    let mut area = [0usize; 7];
    let mut min_x = [width; 7];
    let mut min_y = [height; 7];
    let mut max_x = [0usize; 7];
    let mut max_y = [0usize; 7];
    let mut boundaries: Vec<Vec<(f64, f64)>> = (0..7).map(|_| Vec::new()).collect();

    for y in 0..height {
        for x in 0..width {
            let l = out_label_map[y * width + x] as usize;
            if l == 0 || l > max_s {
                continue;
            }
            area[l] += 1;
            min_x[l] = min_x[l].min(x);
            min_y[l] = min_y[l].min(y);
            max_x[l] = max_x[l].max(x);
            max_y[l] = max_y[l].max(y);

            let is_border = x == 0
                || y == 0
                || x + 1 == width
                || y + 1 == height
                || out_label_map[y * width + (x - 1)] as usize != l
                || out_label_map[y * width + (x + 1)] as usize != l
                || out_label_map[(y - 1) * width + x] as usize != l
                || out_label_map[(y + 1) * width + x] as usize != l;
            if is_border {
                boundaries[l].push((x as f64, y as f64));
            }
        }
    }

    let mut remap = [0u8; 7];
    let mut found = 0usize;
    let wf = width as f64;
    let hf = height as f64;

    for s in 1..=max_s {
        if area[s] < min_area || boundaries[s].len() < 4 {
            continue;
        }
        found += 1;
        remap[s] = found as u8;

        let corners = extract_quad_corners(&boundaries[s], wf, hf);

        let top_w = hypot_px(corners[0], corners[1], wf, hf);
        let bot_w = hypot_px(corners[3], corners[2], wf, hf);
        let left_h = hypot_px(corners[0], corners[3], wf, hf);
        let right_h = hypot_px(corners[1], corners[2], wf, hf);
        let est_aspect = ((top_w + bot_w) / (left_h + right_h).max(1.0)).clamp(0.2, 5.0);

        let base = (found - 1) * 16;
        if base + 15 < out_surfaces.len() {
            out_surfaces[base] = found as f32;
            out_surfaces[base + 1] = area[s] as f32 / total as f32;
            out_surfaces[base + 2] = min_x[s] as f32 / width as f32;
            out_surfaces[base + 3] = min_y[s] as f32 / height as f32;
            out_surfaces[base + 4] = max_x[s] as f32 / width as f32;
            out_surfaces[base + 5] = max_y[s] as f32 / height as f32;
            out_surfaces[base + 6] = corners[0].0 as f32;
            out_surfaces[base + 7] = corners[0].1 as f32;
            out_surfaces[base + 8] = corners[1].0 as f32;
            out_surfaces[base + 9] = corners[1].1 as f32;
            out_surfaces[base + 10] = corners[2].0 as f32;
            out_surfaces[base + 11] = corners[2].1 as f32;
            out_surfaces[base + 12] = corners[3].0 as f32;
            out_surfaces[base + 13] = corners[3].1 as f32;
            out_surfaces[base + 14] = est_aspect as f32;
            out_surfaces[base + 15] = 0.0;
        }
    }

    for px in out_label_map.iter_mut() {
        let v = *px as usize;
        *px = if v < 7 { remap[v] } else { 0 };
    }

    found
}

/// Checks small global translation shifts (dx, dy in [-8..+8] px) so mask boundary pixels
/// align with maximum edge gradient magnitude in the master photo.
fn align_labels_to_photo_edges(labels: &mut [u8], guide_rgba: &[u8], w: usize, h: usize) {
    // Collect sampled mask boundary points
    let mut edge_pts: Vec<(isize, isize)> = Vec::new();
    let step = ((w.max(h)) / 512).max(1);
    let mut y = 2;
    while y < h.saturating_sub(2) {
        let mut x = 2;
        while x < w.saturating_sub(2) {
            let l = labels[y * w + x];
            if l > 0
                && (labels[y * w + x - 1] != l
                    || labels[y * w + x + 1] != l
                    || labels[(y - 1) * w + x] != l
                    || labels[(y + 1) * w + x] != l)
            {
                edge_pts.push((x as isize, y as isize));
            }
            x += step;
        }
        y += step;
    }

    if edge_pts.len() < 24 {
        return;
    }

    // Subsample to at most 1200 edge points for < 2ms search
    let stride = (edge_pts.len() / 1200).max(1);
    let sampled: Vec<(isize, isize)> = edge_pts.into_iter().step_by(stride).collect();

    let grad_at = |x: isize, y: isize| -> f32 {
        if x < 1 || y < 1 || x >= (w as isize - 1) || y >= (h as isize - 1) {
            return 0.0;
        }
        let lum = |xx: isize, yy: isize| -> f32 {
            let p = ((yy as usize) * w + (xx as usize)) * 4;
            0.299 * guide_rgba[p] as f32
                + 0.587 * guide_rgba[p + 1] as f32
                + 0.114 * guide_rgba[p + 2] as f32
        };
        let gx = lum(x + 1, y) - lum(x - 1, y);
        let gy = lum(x, y + 1) - lum(x, y - 1);
        (gx * gx + gy * gy).sqrt()
    };

    let score_shift = |dx: isize, dy: isize| -> f32 {
        let mut sum = 0.0f32;
        for &(ex, ey) in &sampled {
            sum += grad_at(ex + dx, ey + dy);
        }
        sum / sampled.len() as f32
    };

    let base_score = score_shift(0, 0);
    let mut best_dx = 0isize;
    let mut best_dy = 0isize;
    let mut best_score = base_score;

    let max_shift = ((w.max(h) as f32) * 0.008).round().clamp(3.0, 9.0) as isize;
    for dy in -max_shift..=max_shift {
        for dx in -max_shift..=max_shift {
            if dx == 0 && dy == 0 {
                continue;
            }
            let s = score_shift(dx, dy);
            // Require meaningful improvement over (0, 0) so already-locked masks never drift
            if s > best_score * 1.005 && s > base_score * 1.12 {
                best_score = s;
                best_dx = dx;
                best_dy = dy;
            }
        }
    }

    if best_dx == 0 && best_dy == 0 {
        return;
    }

    let orig = labels.to_vec();
    labels.fill(0);
    for yy in 0..h {
        let sy = yy as isize - best_dy;
        if sy < 0 || sy >= h as isize {
            continue;
        }
        for xx in 0..w {
            let sx = xx as isize - best_dx;
            if sx < 0 || sx >= w as isize {
                continue;
            }
            labels[yy * w + xx] = orig[(sy as usize) * w + (sx as usize)];
        }
    }
}

/// Bounded color-similarity edge snap (geodesic BFS up to 2.2% of image dimension):
/// If Nano Banana 3's segmentation stopped slightly short of the real bezel/edge of a clean white
/// or uniform surface (leaving a white strip at the bottom/sides), expands smoothly through
/// identical-color adjacent surface pixels and stops dead at the real edge/bezel!
fn snap_mask_edges_to_photo(
    labels: &mut [u8],
    guide_rgba: &[u8],
    w: usize,
    h: usize,
    max_s: usize,
) {
    let total = w * h;
    let max_dist = ((w.max(h) as f32) * 0.022).round().clamp(6.0, 26.0) as u16;

    // Precompute per-pixel photo edge magnitude to act as a hard barrier
    let mut edge_mag = vec![0.0f32; total];
    for y in 1..(h.saturating_sub(1)) {
        for x in 1..(w.saturating_sub(1)) {
            let idx = y * w + x;
            let p_l = (idx - 1) * 4;
            let p_r = (idx + 1) * 4;
            let p_u = (idx - w) * 4;
            let p_d = (idx + w) * 4;
            let drx = guide_rgba[p_r] as f32 - guide_rgba[p_l] as f32;
            let dgx = guide_rgba[p_r + 1] as f32 - guide_rgba[p_l + 1] as f32;
            let dbx = guide_rgba[p_r + 2] as f32 - guide_rgba[p_l + 2] as f32;
            let dry = guide_rgba[p_d] as f32 - guide_rgba[p_u] as f32;
            let dgy = guide_rgba[p_d + 1] as f32 - guide_rgba[p_u + 1] as f32;
            let dby = guide_rgba[p_d + 2] as f32 - guide_rgba[p_u + 2] as f32;
            edge_mag[idx] =
                ((drx * drx + dgx * dgx + dbx * dbx + dry * dry + dgy * dgy + dby * dby) / 6.0)
                    .sqrt();
        }
    }

    for s in 1..=max_s {
        // Compute color stats (mean RGB + std) of interior pixels of surface `s`
        let mut sum_r = 0.0f64;
        let mut sum_g = 0.0f64;
        let mut sum_b = 0.0f64;
        let mut cnt = 0usize;
        let mut queue: Vec<(usize, u16)> = Vec::new();
        let mut visited = vec![false; total];

        for y in 1..(h.saturating_sub(1)) {
            for x in 1..(w.saturating_sub(1)) {
                let idx = y * w + x;
                if labels[idx] as usize != s {
                    continue;
                }
                let p = idx * 4;
                sum_r += guide_rgba[p] as f64;
                sum_g += guide_rgba[p + 1] as f64;
                sum_b += guide_rgba[p + 2] as f64;
                cnt += 1;

                // Seed BFS with border pixels of surface `s`
                if labels[idx - 1] == 0
                    || labels[idx + 1] == 0
                    || labels[idx - w] == 0
                    || labels[idx + w] == 0
                {
                    queue.push((idx, 0));
                    visited[idx] = true;
                }
            }
        }

        if cnt < 64 || queue.is_empty() {
            continue;
        }

        let mean_r = (sum_r / cnt as f64) as f32;
        let mean_g = (sum_g / cnt as f64) as f32;
        let mean_b = (sum_b / cnt as f64) as f32;

        // Measure surface color uniformity — only run edge snap on reasonably uniform mockup surfaces
        // (clean white/neutral screens, boxes, paper, labels) so patterned scenes never bleed!
        let mut var_sum = 0.0f64;
        let mut sample_cnt = 0usize;
        let mut i = 0;
        while i < total {
            if labels[i] as usize == s {
                let p = i * 4;
                let dr = guide_rgba[p] as f64 - mean_r as f64;
                let dg = guide_rgba[p + 1] as f64 - mean_g as f64;
                let db = guide_rgba[p + 2] as f64 - mean_b as f64;
                var_sum += (dr * dr + dg * dg + db * db) / 3.0;
                sample_cnt += 1;
            }
            i += 7;
        }
        let std_rgb = (var_sum / sample_cnt.max(1) as f64).sqrt() as f32;
        if std_rgb > 36.0 {
            continue;
        }

        // Strict local + global similarity thresholds so expansion fills leftover white surface
        // right up to the bezel/frame and NEVER leaks across an edge or into a dark Dynamic Island!
        let global_tol = (std_rgb * 1.85).clamp(16.0, 38.0);
        let local_tol = 16.0f32;
        let edge_barrier = 22.0f32;

        let mut head = 0usize;
        while head < queue.len() {
            let (cur, dist) = queue[head];
            head += 1;
            if dist >= max_dist {
                continue;
            }
            let cx = cur % w;
            let cy = cur / w;
            let cp = cur * 4;
            let cr = guide_rgba[cp] as f32;
            let cg = guide_rgba[cp + 1] as f32;
            let cb = guide_rgba[cp + 2] as f32;

            let neighbors = [
                if cx > 1 { Some(cur - 1) } else { None },
                if cx + 2 < w { Some(cur + 1) } else { None },
                if cy > 1 { Some(cur - w) } else { None },
                if cy + 2 < h { Some(cur + w) } else { None },
            ];

            for n_opt in neighbors {
                let n = match n_opt {
                    Some(v) => v,
                    None => continue,
                };
                if visited[n] || labels[n] != 0 {
                    continue;
                }
                // Stop dead at sharp real edges (bezels, shadows, Dynamic Island outline)
                if edge_mag[n] > edge_barrier {
                    continue;
                }

                let np = n * 4;
                let nr = guide_rgba[np] as f32;
                let ng = guide_rgba[np + 1] as f32;
                let nb = guide_rgba[np + 2] as f32;

                // Must match both immediate neighbor (smooth surface continuation) AND surface mean color
                let d_local =
                    (((nr - cr) * (nr - cr) + (ng - cg) * (ng - cg) + (nb - cb) * (nb - cb)) / 3.0)
                        .sqrt();
                let d_global = (((nr - mean_r) * (nr - mean_r)
                    + (ng - mean_g) * (ng - mean_g)
                    + (nb - mean_b) * (nb - mean_b))
                    / 3.0)
                    .sqrt();

                if d_local <= local_tol && d_global <= global_tol {
                    visited[n] = true;
                    labels[n] = s as u8;
                    queue.push((n, dist + 1));
                }
            }
        }
    }
}

/// Computes average camera-space 3D surface normal `(nx, ny, nz)` and centroid `(cx, cy)` per surface.
pub fn estimate_3d_faces_meta(
    normals_rgba: &[u8],
    label_map: &[u8],
    width: usize,
    height: usize,
    num_surfaces: usize,
    out_meta: &mut [f32],
) {
    let total = width * height;
    let ns = num_surfaces.min(6);
    if total == 0 || ns == 0 || normals_rgba.len() < total * 4 || label_map.len() < total {
        return;
    }

    let mut sum_nx = [0.0f64; 7];
    let mut sum_ny = [0.0f64; 7];
    let mut sum_nz = [0.0f64; 7];
    let mut sum_x = [0.0f64; 7];
    let mut sum_y = [0.0f64; 7];
    let mut count = [0usize; 7];

    for y in 0..height {
        for x in 0..width {
            let idx = y * width + x;
            let l = label_map[idx] as usize;
            if l == 0 || l > ns {
                continue;
            }
            let p = idx * 4;
            let nx = (normals_rgba[p] as f64 / 255.0) * 2.0 - 1.0;
            let ny = (normals_rgba[p + 1] as f64 / 255.0) * 2.0 - 1.0;
            let nz = (normals_rgba[p + 2] as f64 / 255.0) * 2.0 - 1.0;
            let len = (nx * nx + ny * ny + nz * nz).sqrt().max(1e-6);

            sum_nx[l] += nx / len;
            sum_ny[l] += ny / len;
            sum_nz[l] += nz / len;
            sum_x[l] += x as f64 / width as f64;
            sum_y[l] += y as f64 / height as f64;
            count[l] += 1;
        }
    }

    for s in 1..=ns {
        let base = (s - 1) * 6;
        if base + 5 >= out_meta.len() {
            break;
        }
        let c = count[s].max(1) as f64;
        let ax = sum_nx[s] / c;
        let ay = sum_ny[s] / c;
        let az = sum_nz[s] / c;
        let r_len = (ax * ax + ay * ay + az * az).sqrt();
        let inv = if r_len > 1e-6 { 1.0 / r_len } else { 1.0 };

        out_meta[base] = (ax * inv) as f32;
        out_meta[base + 1] = (ay * inv) as f32;
        out_meta[base + 2] = (az * inv) as f32;
        out_meta[base + 3] = (sum_x[s] / c) as f32;
        out_meta[base + 4] = (sum_y[s] / c) as f32;
        out_meta[base + 5] = r_len.clamp(0.0, 1.0) as f32;
    }
}

fn hypot_px(a: (f64, f64), b: (f64, f64), wf: f64, hf: f64) -> f64 {
    let dx = (b.0 - a.0) * wf;
    let dy = (b.1 - a.1) * hf;
    (dx * dx + dy * dy).sqrt()
}

/// Remove disconnected mask debris before fitting quadrilaterals. Keep narrow
/// faces and substantial regions separated by a real foreground occluder.
fn remove_small_components(labels: &mut [u8], width: usize, height: usize) {
    let mut visited = vec![false; width * height];
    let mut components: Vec<(u8, Vec<usize>)> = Vec::new();
    let mut largest = [0usize; 7];
    for seed in 0..labels.len() {
        let label = labels[seed];
        if label == 0 || label > 6 || visited[seed] { continue; }
        let mut pixels = vec![seed]; visited[seed] = true;
        let mut cursor = 0;
        while cursor < pixels.len() {
            let p = pixels[cursor]; cursor += 1;
            let x = p % width; let y = p / width;
            for neighbor in [if x > 0 { Some(p - 1) } else { None }, if x + 1 < width { Some(p + 1) } else { None }, if y > 0 { Some(p - width) } else { None }, if y + 1 < height { Some(p + width) } else { None }].into_iter().flatten() {
                if !visited[neighbor] && labels[neighbor] == label { visited[neighbor] = true; pixels.push(neighbor); }
            }
        }
        largest[label as usize] = largest[label as usize].max(pixels.len());
        components.push((label, pixels));
    }
    for (label, pixels) in components {
        let threshold = (largest[label as usize] / 200).max(16);
        if pixels.len() < threshold { for p in pixels { labels[p] = 0; } }
    }
}

#[cfg(test)]
mod mask_tests {
    use super::*;
    #[test]
    fn removes_debris_without_dropping_narrow_faces_or_occluded_regions() {
        let (w, h) = (100, 100);
        let mut labels = vec![0; w * h];
        for y in 10..70 { for x in 10..65 { labels[y * w + x] = 1; } }
        for y in 10..70 { for x in 66..70 { labels[y * w + x] = 2; } }
        for y in 80..90 { for x in 10..30 { labels[y * w + x] = 1; } }
        labels[2 * w + 2] = 1; labels[2 * w + 3] = 1;
        remove_small_components(&mut labels, w, h);
        assert_eq!(labels[2 * w + 2], 0);
        assert_eq!(labels[40 * w + 68], 2);
        assert_eq!(labels[85 * w + 20], 1);
    }
}
