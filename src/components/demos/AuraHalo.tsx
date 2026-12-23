import { useEffect, useRef, useState } from 'react';
import { Button, Label, Slider } from '@heroui/react';
import '../../styles/demos.css';
import surface from './DemoSurface.module.css';
import styles from './AuraHalo.module.css';

const vertex = `#version 300 es
void main() {
  vec2 v = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(v * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
uniform float energy;
out vec4 color;
void main() {
  vec2 p = (gl_FragCoord.xy - 400.0) / 215.0;
  float r = length(p);
  float halfWidth = 0.07 * (1.0 + energy);
  float halo = exp2(-max(0.0, r - 1.0) / halfWidth);
  vec3 normal = vec3(p, sqrt(max(0.0, 1.0 - r*r)));
  float light = max(dot(normal, normalize(vec3(-0.5, 0.8, 0.2))), 0.0);
  vec3 tint = mix(vec3(0.21,0.38,1), vec3(1,0.26,0.42),
                  smoothstep(-0.9,0.9,p.x + 0.3*p.y));
  vec3 body = tint * (0.06 + light*light + 0.65*pow(min(r,1.0),18.0));
  vec3 glow = vec3(0.027,0.031,0.071) + tint * halo * 0.85;
  color = vec4(mix(body, glow, smoothstep(0.995,1.005,r)), 1.0);
}`;

function createHalo(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
  if (!gl) return null;
  const program = gl.createProgram();
  if (!program) return null;
  const dispose = () => gl.deleteProgram(program);
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) {
      dispose();
      return null;
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    dispose();
    return null;
  }
  const location = gl.getUniformLocation(program, 'energy');
  return {
    dispose,
    draw(energy: number) {
      gl.useProgram(program);
      gl.uniform1f(location, energy);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}

export default function AuraHalo() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const painter = useRef<ReturnType<typeof createHalo>>(null);
  const [render, setRender] = useState<'pending' | 'webgl' | 'fallback'>('pending');
  const [days, setDays] = useState(9);
  const energy = Math.min(1, Math.log(days) / Math.log(81));
  const width = 7 * (1 + energy);

  useEffect(() => {
    const el = canvas.current!;
    function init() {
      painter.current = createHalo(el);
      setRender(painter.current ? 'webgl' : 'fallback');
    }
    function lost(event: Event) {
      event.preventDefault();
      painter.current = null;
      setRender('fallback');
    }
    init();
    el.addEventListener('webglcontextlost', lost);
    el.addEventListener('webglcontextrestored', init);
    return () => {
      el.removeEventListener('webglcontextlost', lost);
      el.removeEventListener('webglcontextrestored', init);
      painter.current?.dispose();
      painter.current = null;
    };
  }, []);
  useEffect(() => {
    if (render === 'webgl') painter.current?.draw(energy);
  }, [energy, render]);

  // The fallback uses the same half-width for successive halvings of the glow.
  const radius = (215 / 800) * 100;
  const step = (radius * width) / 100;
  const stops = Array.from(
    { length: 9 },
    (_, i) => `rgb(186 135 255 / ${0.85 * 2 ** -i}) ${radius + i * step}%`,
  );
  return (
    <div
      data-book-island=""
      data-demo="aura-halo"
      data-render={render}
      className={`${surface.surface} ${styles.lab}`}
      role="group"
      aria-label="光晕半衰距离实验"
    >
      <div className={styles.scene} aria-hidden="true">
        <canvas ref={canvas} width="800" height="800" />
        {render !== 'webgl' && (
          <div
            className={styles.fallback}
            style={{ backgroundImage: `radial-gradient(circle 100cqw, ${stops.join(',')})` }}
          />
        )}
        {render === 'fallback' && <span className={styles.note}>CSS 近似效果</span>}
      </div>
      <div className={styles.panel}>
        <div className={styles.readout} aria-live="polite" aria-atomic="true">
          <div>光晕半衰距离</div>
          <div className={styles.measure}>
            <span>
              {width.toFixed(1)}
              <small>% R</small>
            </span>
            <span className={styles.energy}>energy {energy.toFixed(3)}</span>
          </div>
        </div>
        <Slider
          minValue={1}
          maxValue={365}
          step={1}
          value={days}
          onChange={(value) => setDays(Array.isArray(value) ? value[0] : value)}
          className={styles.slider}
        >
          <Label>活跃天数</Label>
          <Slider.Output>{({ state }) => `${state.getThumbValue(0)} 天`}</Slider.Output>
          <Slider.Track>
            <Slider.Fill />
            <Slider.Thumb />
          </Slider.Track>
        </Slider>
        <div role="group" aria-label="快捷天数" className={styles.choices}>
          {[1, 9, 81, 365].map((day) => (
            <Button
              key={day}
              size="sm"
              variant="tertiary"
              aria-pressed={days === day}
              onPress={() => setDays(day)}
            >
              {day} 天
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}
