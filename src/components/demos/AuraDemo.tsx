import { useEffect, useRef, useState } from "react";
import { Button } from "@heroui/react";
import { createPainter, frame } from "./aura-renderer";
import styles from "./AuraDemo.module.css";

const chapters = ["流光字标", "三颗光球", "呼吸光球", "日出", "同心光环"];
const last = chapters.length - 1;
const icons = {
  pause: "M9 6v12M15 6v12",
  play: "M7 5l11 7-11 7z",
  expand: "M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6",
  collapse: "M10 4v6H4m10-6v6h6m0 4h-6v6m-4 0v-6H4",
  prev: "M15 5l-7 7 7 7",
  next: "M9 5l7 7-7 7",
  replay: "M4 4v6h6M4 10a8 8 0 1 1 1 7",
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={icons[name]} />
    </svg>
  );
}

export default function AuraDemo() {
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [ready, setReady] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [canExpand, setCanExpand] = useState(false);
  const [animated, setAnimated] = useState(false);
  const controls = useRef<{
    go: (i: number) => void;
    play: (p: boolean) => void;
  } | null>(null);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const el = root.current!,
      target = canvas.current!;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    let painter: ReturnType<typeof createPainter> = null;
    let visible = false,
      moving = !reduce.matches,
      portrait = false;
    let request = 0,
      previous = 0,
      seconds = 0,
      slide = 0,
      shown = 1,
      progress = 1;
    let end = frame(0, false),
      start = end,
      state = end;
    const update = () => {
      painter?.paint(state, seconds);
      if (progress !== shown) {
        el.style.setProperty("--aura-progress", String(progress));
        shown = progress;
      }
    };
    function tick(now: number) {
      request = 0;
      if (!visible || document.hidden || !moving || !painter) return;
      const dt = previous ? Math.min(0.4, (now - previous) / 1000) : 0;
      seconds += dt;
      previous = now;
      if (progress < 1) {
        progress = Math.min(1, progress + dt / 1.45);
        const ease = progress * progress * (3 - 2 * progress);
        state = end.map((v, i) => start[i] + (v - start[i]) * ease);
      }
      update();
      request = requestAnimationFrame(tick);
    }
    function wake() {
      cancelAnimationFrame(request);
      previous = 0;
      if (visible && !document.hidden && painter && moving)
        request = requestAnimationFrame(tick);
    }
    function resize() {
      const w = el.clientWidth,
        h = el.clientHeight;
      if (!w || !h) return;
      const scale = Math.min(
        devicePixelRatio,
        2,
        Math.sqrt(1_450_000 / (w * h)),
      );
      target.width = Math.round(w * scale);
      target.height = Math.round(h * scale);
      if (portrait !== w < h) {
        portrait = w < h;
        start = state = end = frame(slide, portrait);
        progress = 1;
      }
      update();
    }
    function play(next: boolean) {
      moving = next;
      setPlaying(next);
      wake();
    }
    function go(next: number) {
      if (next === slide) return;
      if ((slide === 0 || next === 0) && el.contains(document.activeElement)) {
        el.focus({ preventScroll: true });
      }
      slide = next;
      setIndex(next);
      start = state;
      end = frame(next, portrait);
      progress = !moving || !painter ? 1 : 0;
      if (progress === 1) state = end;
      update();
      wake();
    }
    function init() {
      painter = createPainter(target);
      setAnimated(!!painter);
      resize();
      wake();
    }
    function lost(event: Event) {
      event.preventDefault();
      painter = null;
      progress = 1;
      state = end;
      update();
      setAnimated(false);
      wake();
    }
    const preference = () => {
      play(!reduce.matches);
      if (!moving) {
        state = end;
        progress = 1;
        update();
      }
    };
    const expanded = () => setFullscreen(document.fullscreenElement === el);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      wake();
    });
    const sizes = new ResizeObserver(resize);
    init();
    controls.current = { go, play };
    setReady(true);
    setPlaying(moving);
    setCanExpand(!!document.fullscreenEnabled);
    observer.observe(el);
    sizes.observe(el);
    document.addEventListener("visibilitychange", wake);
    document.addEventListener("fullscreenchange", expanded);
    reduce.addEventListener("change", preference);
    target.addEventListener("webglcontextlost", lost);
    target.addEventListener("webglcontextrestored", init);
    return () => {
      controls.current = null;
      observer.disconnect();
      sizes.disconnect();
      document.removeEventListener("visibilitychange", wake);
      document.removeEventListener("fullscreenchange", expanded);
      reduce.removeEventListener("change", preference);
      target.removeEventListener("webglcontextlost", lost);
      target.removeEventListener("webglcontextrestored", init);
      cancelAnimationFrame(request);
      painter?.dispose();
    };
  }, []);
  const go = (n: number) =>
    controls.current?.go((n + chapters.length) % chapters.length);
  const toggle = () => controls.current?.play(!playing);
  return (
    <div
      ref={root}
      className={styles.stage}
      data-demo="aura"
      data-slide={index}
      data-motion={animated && playing ? "playing" : "still"}
      data-render={animated ? "webgl" : "poster"}
      role="region"
      aria-label="Aura 动效演示"
      aria-roledescription="幻灯片"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        if (e.key === "ArrowLeft") go(index - 1);
        else if (e.key === "ArrowRight") go(index + 1);
        else if (e.key === " " && e.target === e.currentTarget) toggle();
        else return;
        e.preventDefault();
      }}
      onTouchStart={(e) => {
        const t = e.touches[0];
        swipe.current =
          e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
      }}
      onTouchEnd={(e) => {
        const start = swipe.current;
        swipe.current = null;
        if (!start) return;
        const t = e.changedTouches[0],
          dx = t.clientX - start.x;
        if (
          Math.abs(dx) > 45 &&
          Math.abs(dx) > 1.6 * Math.abs(t.clientY - start.y)
        )
          go(index + (dx < 0 ? 1 : -1));
      }}
    >
      {!animated && (
        <div className={styles.poster} aria-hidden="true">
          {index === 0 ? "aura" : ""}
        </div>
      )}
      <canvas ref={canvas} aria-hidden="true" />
      <div className={styles.header}>
        <div>
          {animated && (
            <Button
              className={styles.icon}
              aria-label={playing ? "暂停动画" : "播放动画"}
              onPress={toggle}
            >
              <Icon name={playing ? "pause" : "play"} />
            </Button>
          )}
        </div>
        <span className={styles.brand}>
          <i />
          Aura 2026
        </span>
        <div>
          {canExpand && (
            <Button
              className={styles.icon}
              aria-label={fullscreen ? "退出全屏" : "全屏"}
              onPress={() =>
                void (
                  fullscreen
                    ? document.exitFullscreen()
                    : root.current!.requestFullscreen()
                ).catch(() => setCanExpand(false))
              }
            >
              <Icon name={fullscreen ? "collapse" : "expand"} />
            </Button>
          )}
        </div>
      </div>
      <div
        aria-live="polite"
        aria-atomic="true"
        className={styles.copy}
        key={index}
      >
        {index === 0 && <span>你的 2026 年度回顾</span>}
        {index === 1 && (
          <>
            <span>这一年，你完成了</span>
            <strong>12 件作品</strong>
          </>
        )}
        {index === 2 && (
          <>
            <span>这一年，有</span>
            <strong>81 天</strong>
            <span>留下了创作记录</span>
          </>
        )}
        {index === 3 && (
          <>
            <span>你最常在这个时刻动笔</span>
            <strong>06:42</strong>
          </>
        )}
        {index === 4 && (
          <>
            <span>明年见</span>
            <strong>2027</strong>
          </>
        )}
      </div>
      {ready && (
        <div className={styles.footer}>
          {index === 0 ? (
            <Button className={styles.begin} onPress={() => go(1)}>
              Begin
            </Button>
          ) : (
            <>
              <div className={styles.dots}>
                {chapters.map((s, i) => (
                  <Button
                    key={s}
                    className={styles.dot}
                    aria-label={s}
                    aria-current={i === index ? "step" : undefined}
                    onPress={() => go(i)}
                  />
                ))}
              </div>
              <div className={styles.nav}>
                <Button
                  className={styles.icon}
                  aria-label="上一页"
                  onPress={() => go(index - 1)}
                >
                  <Icon name="prev" />
                </Button>
                <Button
                  className={styles.reset}
                  aria-label="回到封面"
                  onPress={() => go(0)}
                >
                  <Icon name="replay" />
                  重播
                </Button>
                <Button
                  className={styles.icon}
                  aria-label={index === last ? "返回开场" : "下一页"}
                  onPress={() => go(index + 1)}
                >
                  <Icon name="next" />
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
