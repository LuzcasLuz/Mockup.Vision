/** Restrained negative-film response, shared by the viewport, still/video and PSD exporters. */
export const DEFAULT_FILM_STRENGTH = 0.16;
export const MAX_FILM_STRENGTH = 3;
// The photo editor also needs the same optical mapping to position its handles.
export const FILM_LENS = { barrel: .006, overscan: .012 };
export function getFilmStrength(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(MAX_FILM_STRENGTH, value!)) : 0;
}

export function filmSeed(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) % 65521;
}

const VERT = `#version 300 es
precision highp float;
out vec2 uv;
void main() {
  vec2 p = vec2(float((gl_VertexID & 1) * 2 - 1), float((gl_VertexID >> 1) * 2 - 1));
  uv = p * .5 + .5;
  gl_Position = vec4(p, 0., 1.);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 color;
uniform sampler2D source;
uniform sampler2D scatter;
uniform vec2 size;
uniform vec2 stepUv;
uniform float strength;
uniform float seed;
uniform int mode; // 0=exposure extraction, 1=Gaussian diffusion, 2=film response
vec3 linearLight(vec3 c) { return pow(max(c, vec3(0.)), vec3(2.2)); }
vec3 displayLight(vec3 c) { return pow(max(c, vec3(0.)), vec3(1./2.2)); }
float hash(vec2 p) {
  // Integer hash avoids the precision-dependent striping of sin/fract shader noise.
  uvec2 q = uvec2(ivec2(p));
  uint h = q.x * 1597334677u ^ q.y * 3812015801u ^ uint(seed + 1.) * 2798796415u;
  h = (h ^ (h >> 16)) * 2246822519u;
  return float(h ^ (h >> 13)) / 4294967295.;
}
float gaussian(vec2 p) {
  return sqrt(-2. * log(max(.00001, hash(p)))) * cos(6.2831853 * hash(p + vec2(97., 241.)));
}
vec4 photo(vec2 p) { return texture(source, clamp(p, .5 / size, 1. - .5 / size)); }
void main() {
  if (mode == 0) {
    vec4 c = photo(uv);
    vec3 l = linearLight(c.rgb);
    float exposure = dot(l, vec3(.2126, .7152, .0722));
    float bright = smoothstep(.52, .96, exposure);
    // R = narrow red-sensitive emulsion scatter; GBA = neutral lens diffusion.
    color = vec4(exposure * bright * c.a, l * bright * c.a);
    return;
  }
  if (mode == 1) {
    vec4 sum = texture(source, uv) * .227027;
    sum += (texture(source, uv + stepUv * 1.384615) + texture(source, uv - stepUv * 1.384615)) * .316216;
    sum += (texture(source, uv + stepUv * 3.230769) + texture(source, uv - stepUv * 3.230769)) * .070270;
    color = sum;
    return;
  }

  vec2 aspect = size / max(size.x, size.y);
  vec2 radial = (uv - .5) * 2. * aspect;
  float r2 = dot(radial, radial);
  // Inverse barrel mapping with a matching overscan: no black wedges at the frame edge.
  vec2 p = .5 + (uv - .5) * (1. + ${FILM_LENS.barrel} * strength * r2) / (1. + ${FILM_LENS.overscan} * strength);
  vec2 ca = (p - .5) * r2 * .0009 * strength;
  vec4 c = photo(p);
  vec4 red = photo(p + ca), blue = photo(p - ca);
  c.r = mix(c.r, red.r, red.a);
  c.b = mix(c.b, blue.b, blue.a);
  vec3 light = linearLight(c.rgb);

  vec4 glow = texture(scatter, p);
  float exposure = dot(light, vec3(.2126, .7152, .0722));
  float sourceHighlight = exposure * smoothstep(.52, .96, exposure) * c.a;
  // Remove the highlight core. Halation appears around a bright/dark boundary, never as a red wash.
  float halo = max(0., glow.r - sourceHighlight) * (1. - smoothstep(.35, .9, exposure));
  light += strength * (halo * vec3(.105, .023, .004) + glow.gba * .035);
  vec3 rgb = displayLight(light);

  // A mild print toe / shoulder, blended with the original exposure. No preset color cast.
  vec3 response = rgb * (1. + .025 * strength) / (1. + rgb * .025 * strength);
  response += .004 * strength * pow(1. - clamp(rgb, 0., 1.), vec3(3.));
  float lum = dot(response, vec3(.2126, .7152, .0722));
  // Grain is sampled in a fixed 35mm scan space; resizes integrate its variance rather than enlarge it.
  vec2 grainPixel = p * size / max(size.x, size.y) * 3000.;
  float fine = gaussian(floor(grainPixel));
  float cluster = gaussian(floor(grainPixel * .47) + vec2(311., 733.));
  float chromaR = gaussian(floor(grainPixel) + vec2(1871., 2003.));
  float chromaB = gaussian(floor(grainPixel) + vec2(2903., 3257.));
  float integration = min(1., max(size.x, size.y) / 3000.);
  float density = .006 + .018 * sqrt(max(0., 4. * lum * (1. - lum)));
  vec3 grain = vec3(.88 * fine + .12 * cluster) + vec3(chromaR, 0., chromaB) * .12;
  response += grain * density * strength * sqrt(integration);
  response = clamp(response, 0., 1.);
  color = vec4(response, c.a);
}`;

/** Runs on the renderer's existing context; no extra WebGL context per frame or thumbnail. */
export class FilmSimulationPass {
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private source: WebGLTexture;
  private textures: WebGLTexture[];
  private fbos: WebGLFramebuffer[];
  private sourceWidth = 0;
  private sourceHeight = 0;
  private width = 0;
  private height = 0;
  private locations: Record<string, WebGLUniformLocation | null>;
  constructor(private gl: WebGL2RenderingContext) {
    const shaders = [this.compile(gl.VERTEX_SHADER, VERT), this.compile(gl.FRAGMENT_SHADER, FRAG)];
    this.program = gl.createProgram()!;
    shaders.forEach((shader) => gl.attachShader(this.program, shader));
    gl.linkProgram(this.program);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(this.program) ?? 'Film shader linking failed');
    shaders.forEach((shader) => gl.deleteShader(shader));
    this.vao = gl.createVertexArray()!;
    this.source = this.texture();
    this.textures = [this.texture(), this.texture()];
    this.fbos = [gl.createFramebuffer()!, gl.createFramebuffer()!];
    this.locations = Object.fromEntries(['source', 'scatter', 'size', 'stepUv', 'strength', 'seed', 'mode'].map((name) => [name, gl.getUniformLocation(this.program, name)]));
  }
  private compile(type: number, code: string) {
    const gl = this.gl, shader = gl.createShader(type)!;
    gl.shaderSource(shader, code); gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'Film shader compilation failed');
    return shader;
  }
  private texture() {
    const gl = this.gl, texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }
  render(width: number, height: number, strength: number, seed: number, input?: TexImageSource) {
    const gl = this.gl, u = this.locations;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, this.source);
    if (input) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, input);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    } else if (this.sourceWidth === width && this.sourceHeight === height) {
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height);
    } else {
      gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, width, height, 0);
    }
    this.sourceWidth = width;
    this.sourceHeight = height;
    const ratio = Math.min(1, 1024 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * ratio)), h = Math.max(1, Math.round(height * ratio));
    if (w !== this.width || h !== this.height) {
      for (let i = 0; i < 2; i++) {
        gl.bindTexture(gl.TEXTURE_2D, this.textures[i]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos[i]);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.textures[i], 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Film diffusion framebuffer is incomplete');
      }
      this.width = w; this.height = h;
    }
    gl.useProgram(this.program); gl.bindVertexArray(this.vao);
    gl.uniform1i(u.source, 0); gl.uniform1i(u.scatter, 1);
    gl.uniform2f(u.size, width, height); gl.uniform1f(u.strength, strength); gl.uniform1f(u.seed, seed);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.source);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.source);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos[0]); gl.viewport(0, 0, w, h);
    gl.uniform1i(u.mode, 0); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.uniform1i(u.mode, 1);
    // Two separable diffusion scales, continuously sampled to avoid discrete highlight ghosts.
    for (const radius of [0.65, 1.8]) {
      gl.bindTexture(gl.TEXTURE_2D, this.textures[0]); gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos[1]);
      gl.uniform2f(u.stepUv, radius / w, 0); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[1]); gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos[0]);
      gl.uniform2f(u.stepUv, 0, radius / h); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, width, height);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.textures[0]);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.source);
    gl.uniform1i(u.mode, 2); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  dispose() {
    const gl = this.gl;
    [this.source, ...this.textures].forEach((texture) => gl.deleteTexture(texture));
    this.fbos.forEach((fbo) => gl.deleteFramebuffer(fbo));
    gl.deleteVertexArray(this.vao); gl.deleteProgram(this.program);
  }
}

/** Apply after assembling tiles so distortion, diffusion and grain have no tile boundaries. */
export function renderFilmCanvas(input: HTMLCanvasElement | OffscreenCanvas, strength: number, sceneId: string): OffscreenCanvas {
  const output = new OffscreenCanvas(input.width, input.height);
  const gl = output.getContext('webgl2', { alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: true })!;
  if (!gl) throw new Error('WebGL2 is required for film simulation');
  const pass = new FilmSimulationPass(gl);
  const result = new OffscreenCanvas(input.width, input.height);
  try {
    pass.render(input.width, input.height, getFilmStrength(strength), filmSeed(sceneId), input);
    result.getContext('2d')!.drawImage(output, 0, 0);
  } finally {
    pass.dispose();
    // A batch can contain 24 images; release the temporary context immediately.
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
  return result;
}
