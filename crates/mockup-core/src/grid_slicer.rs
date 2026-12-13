//! Deterministic 12-variation contact sheet slicer.
//! Finds exact grid seams via horizontal & vertical gradient/variance profiles
//! and trims divider hairlines cleanly so every tile has crisp edges.

pub fn detect_grid_rects(
    rgba: &[u8],
    width: usize,
    height: usize,
    cols: usize,
    rows: usize,
    out_rects: &mut [u32],
) -> usize {
    if width < cols * 8 || height < rows * 8 || cols == 0 || rows == 0 {
        return 0;
    }

    // Compute luminance buffer once for fast scanning
    let mut lum = vec![0.0f32; width * height];
    for i in 0..(width * height) {
        let p = i * 4;
        lum[i] = 0.299 * rgba[p] as f32 + 0.587 * rgba[p + 1] as f32 + 0.114 * rgba[p + 2] as f32;
    }

    // Measure per-column and per-row interior uniformity + edge jump score
    let mut col_seam = vec![0.0f32; width];
    let mut row_seam = vec![0.0f32; height];

    // A grid divider line has very low variance ALONG the line and strong jump ACROSS it
    for x in 1..(width - 1) {
        let mut mean = 0.0f32;
        let mut edge_sum = 0.0f32;
        let step = (height / 128).max(1);
        let mut count = 0usize;
        let mut y = 0;
        while y < height {
            let idx = y * width + x;
            let v = lum[idx];
            mean += v;
            edge_sum += (lum[idx - 1] - lum[idx + 1]).abs();
            count += 1;
            y += step;
        }
        mean /= count.max(1) as f32;
        let mut var = 0.0f32;
        y = 0;
        while y < height {
            let d = lum[y * width + x] - mean;
            var += d * d;
            y += step;
        }
        let std = (var / count.max(1) as f32).sqrt();
        let edge = edge_sum / count.max(1) as f32;
        // Uniform dividers score high when std is small; jump lines score high when edge is large
        col_seam[x] = (45.0 / (std + 3.0)) + edge * 0.4;
    }

    for y in 1..(height - 1) {
        let mut mean = 0.0f32;
        let mut edge_sum = 0.0f32;
        let step = (width / 128).max(1);
        let mut count = 0usize;
        let mut x = 0;
        while x < width {
            let idx = y * width + x;
            let v = lum[idx];
            mean += v;
            edge_sum += (lum[idx - width] - lum[idx + width]).abs();
            count += 1;
            x += step;
        }
        mean /= count.max(1) as f32;
        let mut var = 0.0f32;
        x = 0;
        while x < width {
            let d = lum[y * width + x] - mean;
            var += d * d;
            x += step;
        }
        let std = (var / count.max(1) as f32).sqrt();
        let edge = edge_sum / count.max(1) as f32;
        row_seam[y] = (45.0 / (std + 3.0)) + edge * 0.4;
    }

    // Detect outer border margin (if the generator added a uniform outer frame)
    let outer_x_min = find_outer_border(&col_seam, 0, (width / 25).min(32), true);
    let outer_x_max = width - find_outer_border(&col_seam, width - 1, (width / 25).min(32), false);
    let outer_y_min = find_outer_border(&row_seam, 0, (height / 25).min(32), true);
    let outer_y_max =
        height - find_outer_border(&row_seam, height - 1, (height / 25).min(32), false);

    let usable_w = (outer_x_max.saturating_sub(outer_x_min)).max(cols * 8);
    let usable_h = (outer_y_max.saturating_sub(outer_y_min)).max(rows * 8);

    // Locate internal column cuts within +/- 3.5% of ideal evenly-spaced positions
    let mut x_cuts = Vec::with_capacity(cols + 1);
    x_cuts.push(outer_x_min);
    let search_rx = ((usable_w as f32 / cols as f32) * 0.08).max(3.0) as usize;
    for c in 1..cols {
        let ideal = outer_x_min + (usable_w * c) / cols;
        let best = find_best_seam(&col_seam, ideal, search_rx, 2, width - 3);
        x_cuts.push(best);
    }
    x_cuts.push(outer_x_max);

    let mut y_cuts = Vec::with_capacity(rows + 1);
    y_cuts.push(outer_y_min);
    let search_ry = ((usable_h as f32 / rows as f32) * 0.08).max(3.0) as usize;
    for r in 1..rows {
        let ideal = outer_y_min + (usable_h * r) / rows;
        let best = find_best_seam(&row_seam, ideal, search_ry, 2, height - 3);
        y_cuts.push(best);
    }
    y_cuts.push(outer_y_max);

    // Subtle safety inset (0.8% of cell dimension, min 2px, max 6px) to strip any 1-3px divider bleed
    let inset_x = ((usable_w / cols) / 120).clamp(2, 6);
    let inset_y = ((usable_h / rows) / 120).clamp(2, 6);

    let mut count = 0usize;
    for r in 0..rows {
        for c in 0..cols {
            let x0 = (x_cuts[c] + inset_x).min(width.saturating_sub(2));
            let x1 = x_cuts[c + 1].saturating_sub(inset_x).max(x0 + 1);
            let y0 = (y_cuts[r] + inset_y).min(height.saturating_sub(2));
            let y1 = y_cuts[r + 1].saturating_sub(inset_y).max(y0 + 1);

            let base = count * 4;
            if base + 3 < out_rects.len() {
                out_rects[base] = x0 as u32;
                out_rects[base + 1] = y0 as u32;
                out_rects[base + 2] = (x1 - x0) as u32;
                out_rects[base + 3] = (y1 - y0) as u32;
                count += 1;
            }
        }
    }

    count
}

fn find_outer_border(scores: &[f32], start: usize, max_scan: usize, forward: bool) -> usize {
    let mut border = 0usize;
    for d in 0..max_scan {
        let idx = if forward {
            start + d
        } else {
            start.saturating_sub(d)
        };
        if idx < scores.len() && scores[idx] > 12.0 {
            border = d + 1;
        } else if d > 2 {
            break;
        }
    }
    border
}

fn find_best_seam(
    scores: &[f32],
    ideal: usize,
    radius: usize,
    min_idx: usize,
    max_idx: usize,
) -> usize {
    let lo = ideal.saturating_sub(radius).max(min_idx);
    let hi = (ideal + radius).min(max_idx);
    let mut best_idx = ideal.clamp(min_idx, max_idx);
    let mut best_val = -1.0f32;

    for i in lo..=hi {
        // Gentle Gaussian prior toward ideal evenly-spaced cut
        let dist = (i as f32 - ideal as f32) / (radius.max(1) as f32);
        let prior = (-0.5 * dist * dist).exp();
        let val = scores[i] * (0.65 + 0.35 * prior);
        if val > best_val {
            best_val = val;
            best_idx = i;
        }
    }

    // Only snap away from ideal if seam signal is meaningfully stronger than background noise
    let ideal_score = scores[ideal.clamp(min_idx, max_idx)];
    if best_val > ideal_score * 1.15 || best_val > 7.5 {
        best_idx
    } else {
        ideal.clamp(min_idx, max_idx)
    }
}
