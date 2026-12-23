import { telemetryTracker } from '@/engine/telemetry'
import type { TransitionType } from '@/types/timeline'

const VERTEX_SHADER = `#version 300 es
precision highp float;

const vec2 POSITIONS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);

const vec2 UVS[4] = vec2[4](
  vec2(0.0, 1.0),
  vec2(1.0, 1.0),
  vec2(0.0, 0.0),
  vec2(1.0, 0.0)
);

out vec2 v_uv;

void main() {
  gl_Position = vec4(POSITIONS[gl_VertexID], 0.0, 1.0);
  v_uv = UVS[gl_VertexID];
}
`

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform vec2 u_outSize;
uniform vec2 u_texSizeA;
uniform vec2 u_texSizeB;
uniform int u_fitA; // 0 = contain, 1 = cover
uniform int u_fitB;
uniform int u_mode; // 0 = single, 1 = crossfade, 2 = wipe_left, 3 = wipe_right, 4 = zoom_in, 5 = slide_left, 6 = dip_to_black
uniform float u_progress;
uniform float u_feather;

vec2 computeFitUV(vec2 uv, vec2 texSize, vec2 outSize, int fitMode) {
  float texAspect = max(texSize.x, 1.0) / max(texSize.y, 1.0);
  float outAspect = max(outSize.x, 1.0) / max(outSize.y, 1.0);
  vec2 scale = vec2(1.0);
  if (fitMode == 1) {
    // cover
    if (texAspect > outAspect) {
      scale.x = outAspect / texAspect;
    } else {
      scale.y = texAspect / outAspect;
    }
  } else {
    // contain
    if (texAspect > outAspect) {
      scale.y = texAspect / outAspect;
    } else {
      scale.x = outAspect / texAspect;
    }
  }
  return (uv - 0.5) * scale + 0.5;
}

vec4 sampleSafe(sampler2D tex, vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return vec4(0.03, 0.04, 0.06, 1.0);
  }
  return texture(tex, uv);
}

void main() {
  vec2 uvA = computeFitUV(v_uv, u_texSizeA, u_outSize, u_fitA);
  vec2 uvB = computeFitUV(v_uv, u_texSizeB, u_outSize, u_fitB);

  if (u_mode == 0) {
    fragColor = sampleSafe(u_texA, uvA);
    return;
  }

  float p = clamp(u_progress, 0.0, 1.0);
  float f = max(u_feather, 0.005);

  if (u_mode == 1) {
    // Crossfade 叠化
    fragColor = mix(sampleSafe(u_texA, uvA), sampleSafe(u_texB, uvB), p);
    return;
  }

  if (u_mode == 2) {
    // Wipe Left 向左擦除（新画面 B 从右侧扫入）
    float edge = 1.0 - p;
    float m = smoothstep(edge - f, edge + f, v_uv.x);
    fragColor = mix(sampleSafe(u_texA, uvA), sampleSafe(u_texB, uvB), m);
    return;
  }

  if (u_mode == 3) {
    // Wipe Right 向右擦除（新画面 B 从左侧扫入）
    float m = smoothstep(p - f, p + f, v_uv.x);
    fragColor = mix(sampleSafe(u_texB, uvB), sampleSafe(u_texA, uvA), m);
    return;
  }

  if (u_mode == 4) {
    // Zoom In 推进放大
    vec2 zA = (uvA - 0.5) / (1.0 + p * 0.45) + 0.5;
    vec2 zB = (uvB - 0.5) / (0.82 + p * 0.18) + 0.5;
    fragColor = mix(sampleSafe(u_texA, zA), sampleSafe(u_texB, zB), p);
    return;
  }

  if (u_mode == 5) {
    // Slide Left 向左推拉
    vec2 shiftedA = vec2(v_uv.x + p, v_uv.y);
    vec2 shiftedB = vec2(v_uv.x - (1.0 - p), v_uv.y);
    if (v_uv.x < 1.0 - p) {
      fragColor = sampleSafe(u_texA, computeFitUV(shiftedA, u_texSizeA, u_outSize, u_fitA));
    } else {
      fragColor = sampleSafe(u_texB, computeFitUV(shiftedB, u_texSizeB, u_outSize, u_fitB));
    }
    return;
  }

  // Dip to Black 闪黑
  if (p < 0.5) {
    float k = 1.0 - p * 2.0;
    fragColor = vec4(sampleSafe(u_texA, uvA).rgb * k, 1.0);
  } else {
    float k = (p - 0.5) * 2.0;
    fragColor = vec4(sampleSafe(u_texB, uvB).rgb * k, 1.0);
  }
}
`

const MODE_INDEX: Record<TransitionType, number> = {
  crossfade: 1,
  wipe_left: 2,
  wipe_right: 3,
  zoom_in: 4,
  slide_left: 5,
  dip_to_black: 6
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('无法创建 WebGL Shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`Shader 编译失败：${info}`)
  }
  return shader
}

/**
 * WebGL2 双纹理转场合成器（同时支持 HTMLCanvasElement 预览与 OffscreenCanvas 离线导出）
 * 直接通过 gl.texImage2D(..., videoFrame) 零 CPU 回读上传 GPU 纹理。
 */
export class TransitionCompositor {
  private readonly canvas: HTMLCanvasElement | OffscreenCanvas
  private readonly gl: WebGL2RenderingContext
  private readonly program: WebGLProgram
  private readonly vao: WebGLVertexArrayObject
  private readonly texA: WebGLTexture
  private readonly texB: WebGLTexture
  private readonly uniforms: Record<string, WebGLUniformLocation | null>

  constructor(canvas: HTMLCanvasElement | OffscreenCanvas, trackTelemetry = true) {
    this.canvas = canvas
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: true
    }) as WebGL2RenderingContext | null

    if (!gl) {
      throw new Error('当前环境不支持 WebGL2')
    }
    this.gl = gl

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER)
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER)
    const program = gl.createProgram()
    if (!program) throw new Error('无法创建 WebGLProgram')
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(program)
      throw new Error(`WebGLProgram 链接失败：${info}`)
    }
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    this.program = program

    const vao = gl.createVertexArray()
    if (!vao) throw new Error('无法创建 VAO')
    this.vao = vao

    this.texA = this.createTexture()
    this.texB = this.createTexture()

    this.uniforms = {
      u_texA: gl.getUniformLocation(program, 'u_texA'),
      u_texB: gl.getUniformLocation(program, 'u_texB'),
      u_outSize: gl.getUniformLocation(program, 'u_outSize'),
      u_texSizeA: gl.getUniformLocation(program, 'u_texSizeA'),
      u_texSizeB: gl.getUniformLocation(program, 'u_texSizeB'),
      u_fitA: gl.getUniformLocation(program, 'u_fitA'),
      u_fitB: gl.getUniformLocation(program, 'u_fitB'),
      u_mode: gl.getUniformLocation(program, 'u_mode'),
      u_progress: gl.getUniformLocation(program, 'u_progress'),
      u_feather: gl.getUniformLocation(program, 'u_feather')
    }

    if (trackTelemetry) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info')
      const renderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : 'WebGL2'
      telemetryTracker.setWebGLBackend(`WebGL2 (${renderer.slice(0, 28)})`)
    }
  }

  private createTexture(): WebGLTexture {
    const gl = this.gl
    const tex = gl.createTexture()
    if (!tex) throw new Error('无法创建 WebGL 纹理')
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    return tex
  }

  private uploadFrame(unit: number, tex: WebGLTexture, frame: VideoFrame): void {
    const gl = this.gl
    gl.activeTexture(unit)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame)
  }

  renderBlank(): void {
    const gl = this.gl
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.clearColor(0.055, 0.065, 0.09, 1.0)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }

  renderSingle(frameA: VideoFrame, fit: 'contain' | 'cover' = 'cover'): void {
    const gl = this.gl
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)

    this.uploadFrame(gl.TEXTURE0, this.texA, frameA)
    gl.uniform1i(this.uniforms.u_texA, 0)
    gl.uniform2f(this.uniforms.u_outSize, this.canvas.width, this.canvas.height)
    gl.uniform2f(this.uniforms.u_texSizeA, frameA.displayWidth || frameA.codedWidth, frameA.displayHeight || frameA.codedHeight)
    gl.uniform1i(this.uniforms.u_fitA, fit === 'cover' ? 1 : 0)
    gl.uniform1i(this.uniforms.u_mode, 0)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  renderTransition(
    frameA: VideoFrame,
    frameB: VideoFrame,
    type: TransitionType,
    progress: number,
    fitA: 'contain' | 'cover' = 'cover',
    fitB: 'contain' | 'cover' = 'cover',
    feather = 0.08
  ): void {
    const gl = this.gl
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)

    this.uploadFrame(gl.TEXTURE0, this.texA, frameA)
    this.uploadFrame(gl.TEXTURE1, this.texB, frameB)

    gl.uniform1i(this.uniforms.u_texA, 0)
    gl.uniform1i(this.uniforms.u_texB, 1)
    gl.uniform2f(this.uniforms.u_outSize, this.canvas.width, this.canvas.height)
    gl.uniform2f(this.uniforms.u_texSizeA, frameA.displayWidth || frameA.codedWidth, frameA.displayHeight || frameA.codedHeight)
    gl.uniform2f(this.uniforms.u_texSizeB, frameB.displayWidth || frameB.codedWidth, frameB.displayHeight || frameB.codedHeight)
    gl.uniform1i(this.uniforms.u_fitA, fitA === 'cover' ? 1 : 0)
    gl.uniform1i(this.uniforms.u_fitB, fitB === 'cover' ? 1 : 0)
    gl.uniform1i(this.uniforms.u_mode, MODE_INDEX[type] ?? 1)
    gl.uniform1f(this.uniforms.u_progress, progress)
    gl.uniform1f(this.uniforms.u_feather, feather)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  dispose(): void {
    const gl = this.gl
    gl.deleteTexture(this.texA)
    gl.deleteTexture(this.texB)
    gl.deleteVertexArray(this.vao)
    gl.deleteProgram(this.program)
  }
}
