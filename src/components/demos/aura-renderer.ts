import { fragment, vertex } from "./aura-shader";

// Draw our own rounded lettering. No font download or text metrics on the hot path.
function lettering() {
  const page = document.createElement("canvas");
  page.width = 2048;
  page.height = 1024;
  const ctx = page.getContext("2d", { willReadFrequently: true })!;
  const a = new Path2D(
    "M10 77 C20 27 67 0 132 0 Q250 0 250 103 V253 Q250 264 239 264 H182 Q171 264 171 253 V234 C133 292 0 279 0 194 Q0 123 98 112 L140 106 Q165 103 165 84 Q165 57 133 57 Q107 57 99 82 Q97 90 89 90 H21 Q7 90 10 77 M165 141 Q158 149 124 155 Q87 161 87 184 C87 223 165 215 165 164 Z",
  );
  const u = new Path2D(
    "M261 20 Q261 6 275 6 H335 Q349 6 349 20 V150 C349 211 414 207 414 152 V20 Q414 6 428 6 H488 Q502 6 502 20 V254 Q502 264 492 264 H429 Q419 264 419 254 V231 C374 297 261 275 261 174 Z",
  );
  const r = new Path2D(
    "M507 20 Q507 6 521 6 H577 Q591 6 591 20 V51 Q620 4 665 3 Q678 3 678 17 V75 Q678 88 666 87 C618 82 595 108 595 159 V251 Q595 264 582 264 H520 Q507 264 507 251 Z",
  );
  ctx.scale(2, 2);
  ctx.translate(52, 48);
  ctx.fillStyle = "white";
  ctx.fill(a, "evenodd");
  ctx.fill(u);
  ctx.fill(r);
  ctx.translate(670, 0);
  ctx.fill(a, "evenodd");
  const { width: w, height: h } = page;
  const pixels = ctx.getImageData(0, 0, w, h);
  const scratch = document.createElement("canvas");
  scratch.width = w;
  scratch.height = h;
  const brush = scratch.getContext("2d", { willReadFrequently: true })!;
  // Subtract shifted copies of the glyph to build the bevel and the hairline.
  for (const [channel, sigma, offset] of [
    [1, 26, 18],
    [2, 5, 4],
  ]) {
    brush.clearRect(0, 0, w, h);
    brush.filter = "blur(" + sigma + "px)";
    brush.drawImage(page, 0, offset);
    const soft = brush.getImageData(0, 0, w, h).data;
    for (let i = 0; i < soft.length; i += 4) {
      pixels.data[i + channel] = Math.max(0, pixels.data[i + 3] - soft[i + 3]);
    }
  }
  for (let i = 0; i < pixels.data.length; i += 4)
    pixels.data[i] = pixels.data[i + 3];
  return pixels;
}

const pink = [1, 0.038, 0.29],
  blue = [0.22, 0.29, 1],
  peach = [1, 0.38, 0.12];

// Each keyframe packs the two background weights, then three discs (x, y,
// radius, opacity) and their RGB colours in the order expected by the shader.
export function frame(index: number, portrait: boolean) {
  const y = portrait ? 0.67 : 0.69;
  const radius = portrait ? 0.145 : 0.185;
  const mid = portrait ? [0.5, 0.61, 0.26] : [0.736, 0.46, 0.267];
  const sun = portrait ? [0.5, 1.39, 1] : [0.5, 1.78, 1.13];
  const ring = [0.5, 0.5, 0.4];
  switch (index) {
    case 0:
      return [
        1,
        0,
        0.25,
        1.23,
        0.09,
        0,
        0.5,
        1.25,
        0.11,
        0,
        0.75,
        1.23,
        0.09,
        0,
        ...pink,
        ...blue,
        ...peach,
      ];
    case 1: {
      const left = [0.19, y, radius, 1];
      const centre = [0.5, y - 0.066, radius * 1.16, 1];
      const right = [0.81, y, radius, 1];
      return [0, 0, ...left, ...centre, ...right, ...pink, ...blue, ...peach];
    }
    // Keep the centre ball alive when its neighbours converge.
    case 2:
      return [
        0,
        0,
        ...mid,
        0,
        ...mid,
        1,
        ...mid,
        0,
        ...pink,
        ...pink,
        ...peach,
      ];
    case 3:
      return [
        0,
        0,
        ...sun,
        0,
        ...sun,
        1,
        ...sun,
        0,
        ...pink,
        ...peach,
        ...blue,
      ];
    default:
      return [
        0,
        1,
        ...ring,
        0,
        ...ring,
        1,
        ...ring,
        0,
        ...blue,
        ...blue,
        ...pink,
      ];
  }
}

export function createPainter(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    depth: false,
    antialias: false,
  });
  if (!gl) return null;
  const program = gl.createProgram()!;
  const mask = gl.createTexture();
  const dispose = () => {
    gl.deleteTexture(mask);
    gl.deleteProgram(program);
  };
  try {
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw Error(gl.getShaderInfoLog(shader) ?? "Shader compilation failed");
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw Error(gl.getProgramInfoLog(program) ?? "Program link failed");
    gl.useProgram(program);
    gl.bindTexture(gl.TEXTURE_2D, mask);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      gl.LINEAR_MIPMAP_LINEAR,
    );
    const data = lettering();
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      data.width,
      data.height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      data.data,
    );
    gl.generateMipmap(gl.TEXTURE_2D);
    const [size, time, cover, rings, balls, hues] = [
      "size",
      "time",
      "cover",
      "rings",
      "balls[0]",
      "hues[0]",
    ].map((k) => gl.getUniformLocation(program, k));
    return {
      dispose,
      paint(state: number[], seconds: number) {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.uniform2f(size, canvas.width, canvas.height);
        gl.uniform1f(time, seconds);
        gl.uniform1f(cover, state[0]);
        gl.uniform1f(rings, state[1]);
        gl.uniform4fv(balls, state.slice(2, 14));
        gl.uniform3fv(hues, state.slice(14));
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      },
    };
  } catch (error) {
    dispose();
    console.warn("Aura demo: static rendering", error);
    return null;
  }
}
