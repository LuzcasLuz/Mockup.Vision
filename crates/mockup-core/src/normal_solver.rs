//! Cylindrical and Irregular/Organic UV warp field solvers powered by
//! Nano Banana 3 camera-space 3D surface normals and optional metric depth.

use std::f32::consts::PI;

/// Generates a dense float32 `(u, v)` warp field (`width * height * 2` floats) for a cylindrical/circular object.
/// Uses surface normals `nx = sin(theta)` to unwrap the label cleanly around the cylinder,
/// and estimates camera vertical pitch from `ny` to curve horizontal text lines elliptically!
/// Writes 4 meta floats to `out_meta`: `[wrap_aspect, camera_pitch_rad, axis_angle_rad, valid_coverage]`.
pub fn build_cylindrical_uv_field(
    normals_rgba: &[u8],
    mask_alpha: &[u8],
    width: usize,
    height: usize,
    out_uv: &mut [f32],
    out_meta: &mut [f32; 4],
) {
    let total = width * height;
    if total == 0 || out_uv.len() < total * 2 || mask_alpha.len() < total {
        return;
    }

    // Find bounding box, centroid, and principal axis of the masked cylinder
    let mut min_x = width;
    let mut max_x = 0usize;
    let mut min_y = height;
    let mut max_y = 0usize;
    let mut sum_x = 0.0f64;
    let mut sum_y = 0.0f64;
    let mut sum_ny = 0.0f64;
    let mut count = 0usize;

    for y in 0..height {
        for x in 0..width {
            let idx = y * width + x;
            if mask_alpha[idx] < 16 {
                continue;
            }
            min_x = min_x.min(x);
            max_x = max_x.max(x);
            min_y = min_y.min(y);
            max_y = max_y.max(y);
            sum_x += x as f64;
            sum_y += y as f64;
            if normals_rgba.len() >= total * 4 {
                let ny = (normals_rgba[idx * 4 + 1] as f64 / 255.0) * 2.0 - 1.0;
                sum_ny += ny;
            }
            count += 1;
        }
    }

    if count < 16 {
        out_uv.fill(-1.0);
        *out_meta = [1.5, 0.0, 0.0, 0.0];
        return;
    }

    let cx = sum_x / count as f64;
    let cy = sum_y / count as f64;

    // Principal axis orientation via 2nd central moments (handles slightly tilted bottles/cups!)
    let mut mu20 = 0.0f64;
    let mut mu02 = 0.0f64;
    let mut mu11 = 0.0f64;
    for y in min_y..=max_y {
        for x in min_x..=max_x {
            if mask_alpha[y * width + x] < 16 {
                continue;
            }
            let dx = x as f64 - cx;
            let dy = y as f64 - cy;
            mu20 += dx * dx;
            mu02 += dy * dy;
            mu11 += dx * dy;
        }
    }

    // Angle of the vertical cylinder spine relative to image Y-axis (clamped if near-vertical)
    let major_angle = 0.5 * (2.0 * mu11).atan2(mu20 - mu02);
    // Perpendicular to major axis gives the horizontal wrap direction
    let mut axis_tilt = major_angle - std::f64::consts::FRAC_PI_2;
    if axis_tilt.abs() > 0.45 {
        axis_tilt = 0.0; // Default upright when silhouette is short/squat (e.g. mug/can)
    }

    let cos_a = axis_tilt.cos() as f32;
    let sin_a = axis_tilt.sin() as f32;

    // Project mask bounds into cylinder local coordinates (lx, ly)
    let mut min_lx = f32::INFINITY;
    let mut max_lx = f32::NEG_INFINITY;
    let mut min_ly = f32::INFINITY;
    let mut max_ly = f32::NEG_INFINITY;

    for y in min_y..=max_y {
        for x in min_x..=max_x {
            if mask_alpha[y * width + x] < 16 {
                continue;
            }
            let dx = x as f32 - cx as f32;
            let dy = y as f32 - cy as f32;
            let lx = dx * cos_a + dy * sin_a;
            let ly = -dx * sin_a + dy * cos_a;
            min_lx = min_lx.min(lx);
            max_lx = max_lx.max(lx);
            min_ly = min_ly.min(ly);
            max_ly = max_ly.max(ly);
        }
    }

    let half_w = ((max_lx - min_lx) * 0.5).max(1.0);
    let cyl_h = (max_ly - min_ly).max(1.0);
    let mid_lx = (min_lx + max_lx) * 0.5;

    // Average camera pitch from normal Y component: positive ny means camera looks slightly down at cylinder
    let avg_ny = (sum_ny / count as f64).clamp(-0.65, 0.65) as f32;
    let pitch = avg_ny.asin();
    let has_normals = normals_rgba.len() >= total * 4;

    // Compute pixel-aligned cylindrical UV field with limb smoothing
    for y in 0..height {
        for x in 0..width {
            let idx = y * width + x;
            let o = idx * 2;
            let dx = x as f32 - cx as f32;
            let dy = y as f32 - cy as f32;
            let lx = dx * cos_a + dy * sin_a;
            let ly = -dx * sin_a + dy * cos_a;

            // Normalized horizontal position [-1..1] across visible cylinder diameter
            let geom_s = ((lx - mid_lx) / half_w).clamp(-0.995, 0.995);

            // Blend geometric cylinder sin(theta) with Nano Banana 3 normal nx (handles conical taper too!)
            let sin_theta = if has_normals && mask_alpha[idx] >= 16 {
                let p = idx * 4;
                let nx_raw = (normals_rgba[p] as f32 / 255.0) * 2.0 - 1.0;
                let ny_raw = (normals_rgba[p + 1] as f32 / 255.0) * 2.0 - 1.0;
                let nx_rot = (nx_raw * cos_a + ny_raw * sin_a).clamp(-0.995, 0.995);
                // Blend 65% geometric stability + 35% per-pixel normal detail
                (geom_s * 0.65 + nx_rot * 0.35).clamp(-0.995, 0.995)
            } else {
                geom_s
            };

            let theta = sin_theta.asin(); // -PI/2 .. +PI/2 across visible front 180°
            let u = 0.5 + theta / PI;

            // Elliptical vertical curvature induced by camera pitch: cos(theta) bows downward when looking down
            let cos_theta = theta.cos();
            let bow = pitch.sin() * half_w * (cos_theta - 0.5) * 0.38;
            let v = (ly - min_ly - bow) / cyl_h;

            out_uv[o] = u;
            out_uv[o + 1] = v;
        }
    }

    // Physical unwrapped visible label aspect = (PI * radius) / height
    let unwrapped_aspect = ((PI * half_w) / cyl_h).clamp(0.4, 5.0);
    *out_meta = [
        unwrapped_aspect,
        pitch,
        axis_tilt as f32,
        count as f32 / total as f32,
    ];
}

/// Builds a smooth organic/irregular UV deformation field (`width * height * 2` floats)
/// by integrating Nano Banana 3 camera-space 3D surface normals (via Red-Black SOR Poisson solver)
/// fused with optional metric depth, then mapping tangent displacement over the surface bounding quad.
pub fn build_irregular_uv_field(
    normals_rgba: &[u8],
    depth_rgba: &[u8],
    has_depth: bool,
    mask_alpha: &[u8],
    width: usize,
    height: usize,
    strength: f32,
    iterations: usize,
    out_uv: &mut [f32],
) {
    let total = width * height;
    if total == 0 || out_uv.len() < total * 2 || mask_alpha.len() < total {
        return;
    }

    // Bounding box of the editable irregular region
    let mut min_x = width;
    let mut max_x = 0usize;
    let mut min_y = height;
    let mut max_y = 0usize;
    let mut count = 0usize;

    for y in 0..height {
        for x in 0..width {
            if mask_alpha[y * width + x] >= 16 {
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                min_y = min_y.min(y);
                max_y = max_y.max(y);
                count += 1;
            }
        }
    }

    if count < 16 {
        for y in 0..height {
            for x in 0..width {
                let o = (y * width + x) * 2;
                out_uv[o] = x as f32 / width.max(1) as f32;
                out_uv[o + 1] = y as f32 / height.max(1) as f32;
            }
        }
        return;
    }

    // Run Poisson normal integration at working grid (downsampled to <=256px max dim for <12ms solve!)
    let scale = ((width.max(height) as f32) / 256.0).max(1.0);
    let gw = ((width as f32 / scale).round() as usize).clamp(16, 256);
    let gh = ((height as f32 / scale).round() as usize).clamp(16, 256);

    let mut p_slope = vec![0.0f32; gw * gh];
    let mut q_slope = vec![0.0f32; gw * gh];
    let mut gmask = vec![false; gw * gh];

    let has_normals = normals_rgba.len() >= total * 4;
    for gy in 0..gh {
        let sy = ((gy as f32 + 0.5) * (height as f32 / gh as f32)).min((height - 1) as f32) as usize;
        for gx in 0..gw {
            let sx =
                ((gx as f32 + 0.5) * (width as f32 / gw as f32)).min((width - 1) as f32) as usize;
            let sidx = sy * width + sx;
            let gidx = gy * gw + gx;
            if mask_alpha[sidx] >= 16 {
                gmask[gidx] = true;
                if has_normals {
                    let sp = sidx * 4;
                    let nx = (normals_rgba[sp] as f32 / 255.0) * 2.0 - 1.0;
                    let ny = (normals_rgba[sp + 1] as f32 / 255.0) * 2.0 - 1.0;
                    let nz = ((normals_rgba[sp + 2] as f32 / 255.0) * 2.0 - 1.0).max(0.22);
                    p_slope[gidx] = (-nx / nz).clamp(-2.5, 2.5);
                    q_slope[gidx] = (-ny / nz).clamp(-2.5, 2.5);
                }
            }
        }
    }

    // Divergence div = dp/dx + dq/dy
    let mut div = vec![0.0f32; gw * gh];
    for gy in 1..(gh - 1) {
        for gx in 1..(gw - 1) {
            let i = gy * gw + gx;
            if !gmask[i] {
                continue;
            }
            let dp = 0.5 * (p_slope[i + 1] - p_slope[i - 1]);
            let dq = 0.5 * (q_slope[i + gw] - q_slope[i - gw]);
            div[i] = dp + dq;
        }
    }

    // Red-Black SOR Poisson solver: Laplacian(Z) = div
    let mut z = vec![0.0f32; gw * gh];
    let omega = 1.72f32;
    let iters = iterations.clamp(16, 120);
    for _ in 0..iters {
        for parity in 0..2 {
            for gy in 1..(gh - 1) {
                let start_x = 1 + ((gy + parity) & 1);
                let mut gx = start_x;
                while gx < gw - 1 {
                    let i = gy * gw + gx;
                    if gmask[i] {
                        let z_new = 0.25
                            * (z[i - 1] + z[i + 1] + z[i - gw] + z[i + gw] - div[i]);
                        z[i] = z[i] + omega * (z_new - z[i]);
                    }
                    gx += 2;
                }
            }
        }
    }

    // Normalize integrated height field to zero mean & unit std inside mask
    let mut z_mean = 0.0f32;
    let mut z_cnt = 0usize;
    for i in 0..(gw * gh) {
        if gmask[i] {
            z_mean += z[i];
            z_cnt += 1;
        }
    }
    z_mean /= z_cnt.max(1) as f32;
    let mut z_var = 0.0f32;
    for i in 0..(gw * gh) {
        if gmask[i] {
            let d = z[i] - z_mean;
            z_var += d * d;
        }
    }
    let z_std = (z_var / z_cnt.max(1) as f32).sqrt().max(1e-4);

    // Build full-resolution UV field combining base bounding coordinates + normal/height fold displacement
    let bw = (max_x - min_x).max(1) as f32;
    let bh = (max_y - min_y).max(1) as f32;
    let disp_scale = strength.clamp(0.0, 2.5) * 0.048;

    for y in 0..height {
        let fy = (y as f32 / height as f32) * (gh - 1) as f32;
        let gy0 = (fy.floor() as usize).min(gh - 2);
        let ty = fy - gy0 as f32;

        for x in 0..width {
            let fx = (x as f32 / width as f32) * (gw - 1) as f32;
            let gx0 = (fx.floor() as usize).min(gw - 2);
            let tx = fx - gx0 as f32;

            let idx = y * width + x;
            let u0 = (x as f32 - min_x as f32) / bw;
            let v0 = (y as f32 - min_y as f32) / bh;

            // Bilinear sample smooth height gradient + local normal tilt
            let i00 = gy0 * gw + gx0;
            let i10 = i00 + 1;
            let i01 = i00 + gw;
            let i11 = i01 + 1;

            let z_val = ((z[i00] * (1.0 - tx) + z[i10] * tx) * (1.0 - ty)
                + (z[i01] * (1.0 - tx) + z[i11] * tx) * ty
                - z_mean)
                / z_std;

            let mut dx_disp = 0.0f32;
            let mut dy_disp = 0.0f32;
            if has_normals {
                let sp = idx * 4;
                let nx = (normals_rgba[sp] as f32 / 255.0) * 2.0 - 1.0;
                let ny = (normals_rgba[sp + 1] as f32 / 255.0) * 2.0 - 1.0;
                // Surface folds pull UV along tangent normal + integrated height relief
                dx_disp = nx * disp_scale + (u0 - 0.5) * z_val * disp_scale * 0.35;
                dy_disp = ny * disp_scale + (v0 - 0.5) * z_val * disp_scale * 0.35;
            }

            if has_depth && depth_rgba.len() >= total * 4 {
                let dp = idx * 4;
                let d_lum = (0.299 * depth_rgba[dp] as f32
                    + 0.587 * depth_rgba[dp + 1] as f32
                    + 0.114 * depth_rgba[dp + 2] as f32)
                    / 255.0
                    - 0.5;
                dx_disp += (u0 - 0.5) * d_lum * disp_scale * 0.45;
                dy_disp += (v0 - 0.5) * d_lum * disp_scale * 0.45;
            }

            let o = idx * 2;
            out_uv[o] = u0 + dx_disp;
            out_uv[o + 1] = v0 + dy_disp;
        }
    }
}
