// 三只蜜蜂在同一张透明图上。记录各自的裁切边界、身体中心、高度、翅根和振翅频率。
const sprites = [
  { left: 0, right: 715, x: 375, y: 360, height: 625, wingX: 269, wingY: 381, hz: 3.5 },
  { left: 715, right: 1470, x: 1092, y: 366, height: 613, wingX: 1184, wingY: 413, hz: 4 },
  { left: 1470, right: 2172, x: 1806, y: 359, height: 653, wingX: 1673, wingY: 366, hz: 3 },
] as const;

const { sin, cos, PI } = Math;
const turn = 2 * PI;
const period = 6;

function smooth(start: number, end: number, time: number) {
  const u = Math.min(1, Math.max(0, (time - start) / (end - start)));
  return u * u * (3 - 2 * u);
}

async function layer(src: string | undefined) {
  if (!src) throw new Error("Missing bee illustration layer");
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

async function createScene(c: CanvasRenderingContext2D) {
  const { width, height, dataset } = c.canvas;
  const [hive, cell, bees] = await Promise.all([
    layer(dataset.hive),
    layer(dataset.cell),
    layer(dataset.bees),
  ]);
  // 布局基于 1800 × 1394 画稿；不同屏幕上静态图和画布占据相同空间。
  const scale = Math.min(width / 1800, height / 1394);
  c.translate((width - scale * 1800) / 2, (height - scale * 1394) / 2);
  c.scale(scale, scale);
  c.imageSmoothingQuality = "high";

  const wingShape = new Path2D(
    "M 0 0 C 38 -42 82 -76 159 -68 C 197 -64 225 -47 218 -9 C 213 32 174 57 126 51 C 73 46 41 17 0 0 Z",
  );
  const fold = new Path2D("M 2 0 Q 103 -14 200 -27 Q 125 -25 70 -17 Z");
  const paper = c.createLinearGradient(0, -67, 0, 60);
  paper.addColorStop(0, "#fff4d7");
  paper.addColorStop(0.38, "#fffef7");
  paper.addColorStop(0.47, "#f9eed6");
  paper.addColorStop(0.5, "#dbc3a0");
  paper.addColorStop(0.79, "#fff7e8");
  paper.addColorStop(1, "#efdfca");
  const shade = c.createLinearGradient(0, 0, 190, 0);
  shade.addColorStop(0, "rgba(78,39,6,.31)");
  shade.addColorStop(0.85, "rgba(128,82,36,0)");

  function wing(angle: number, length: number, thickness: number) {
    c.save();
    c.rotate(angle);
    c.scale(length / 218, thickness);
    c.fillStyle = paper;
    c.fill(wingShape);
    c.strokeStyle = "#d3b592";
    c.lineWidth = 2.5;
    c.stroke(wingShape);
    c.fillStyle = "#fffdf1d9";
    c.fill(fold);
    c.fillStyle = shade;
    c.fill(wingShape);
    c.restore();
  }

  function bee(
    index: 0 | 1 | 2,
    t: number,
    x: number,
    y: number,
    h: number,
    tilt: number,
    effort: number,
  ) {
    const sprite = sprites[index];
    const ratio = h / sprite.height;
    const w = sprite.right - sprite.left;
    c.save();
    c.translate(x, y);
    c.rotate(tilt);
    // 前后翅错拍，折起时缩短投影，身体始终保持原始比例。
    c.save();
    c.translate((sprite.wingX - sprite.x) * ratio, (sprite.wingY - sprite.y) * ratio);
    const right = index === 1;
    if (!right) c.scale(-1, 1);
    const phase = turn * (t * sprite.hz + index * 0.22);
    const size = h * (right ? 0.56 : 0.51);
    const angle = right ? -0.14 : -0.065;
    wing(angle - 0.15 + 0.26 * sin(phase - 0.62), size * 0.91, 0.85 + sin(phase) * 0.12);
    wing(
      angle - 0.79 + (0.27 + 0.09 * effort) * sin(phase),
      size * (1.14 + 0.045 * cos(phase)),
      0.91 - 0.22 * cos(phase),
    );
    c.restore();
    c.scale(ratio, ratio);
    c.drawImage(
      bees,
      sprite.left,
      0,
      w,
      bees.naturalHeight,
      sprite.left - sprite.x,
      -sprite.y,
      w,
      bees.naturalHeight,
    );
    c.restore();
  }

  const star = new Path2D("M0 -1.2 Q.1 -.1 1.2 0 Q.1 .1 0 1.2 Q-.1 .1 -1.2 0 Q-.1 -.1 0 -1.2Z");
  function gleam(x: number, y: number, radius: number, color: string) {
    if (radius < 0.1) return;
    c.save();
    c.translate(x, y);
    c.scale(radius, radius);
    c.fillStyle = color;
    c.fill(star);
    c.lineWidth = 0.047;
    c.strokeStyle = "#e89b3b";
    c.stroke(star);
    c.restore();
  }

  const ray = new Path2D("M-6 -14 L-12 -51 Q-12 -59 0 -59 Q12 -59 12 -51 L6 -14 Q0 -8 -6 -14");
  return (t: number) => {
    c.clearRect(-1, -1, 1802, 1396);
    const a = (t * turn) / period;
    // 红围巾蜜蜂送入最后一格，短暂回弹，随后带回起点，首尾位置和翼拍相接。
    const joined = smooth(1.05, 2.44, t) - smooth(4.25, 5.86, t);
    const air = 1 - joined;
    const pulse = Math.max(0, t - 2.44);
    const kick = sin(pulse * 21) * Math.exp(-pulse * 5.8);
    const lift = smooth(2.4, 3.12, t) - smooth(3.51, 4.27, t);
    const x = 1156 + air * (60 + 6 * sin(a)) + sin(air * PI) * 17 - 7 * kick;
    const y = 570 - air * (85 + 11 * cos(2 * a)) - sin(air * PI) * 10 + 11 * kick;
    c.drawImage(hive, 227, 86 + kick * 3);
    c.save();
    c.translate(x, y + kick * 3);
    c.rotate((-0.222 + sin(2 * a) * 0.018) * air + 0.025 * kick);
    c.shadowColor = `rgba(84,43,5,${0.2 * air})`;
    c.shadowBlur = scale * 14;
    c.shadowOffsetY = air * scale * 12;
    c.drawImage(cell, -226, -204, 452, 414);
    c.restore();

    bee(
      1,
      t,
      x + 283 - joined * 30 + lift * 54 + 5 * sin(a * 2),
      y - 147 - lift * 63 + 6 * cos(a * 3),
      399,
      0.015 + 0.04 * air + 0.036 * sin(2 * a) - 0.065 * lift,
      air,
    );
    bee(
      0,
      t,
      381 + 9 * sin(a),
      385 + 14 * cos(2 * a) + lift * 12,
      443,
      0.045 + sin(a * 2 + 0.2) * 0.046 + lift * 0.057,
      0.55,
    );
    bee(
      2,
      t,
      781 + 25 * sin(a - 0.3) + 19 * lift,
      1130 + 13 * cos(2 * a) - 26 * lift,
      419,
      0.022 + 0.065 * sin(a + 0.3),
      0.6,
    );

    c.save();
    c.translate(x - 76, y - 206);
    c.rotate(-0.44);
    c.globalAlpha = air;
    for (let i = -1; i <= 1; i++) {
      c.save();
      c.rotate(i * 0.68);
      c.fillStyle = i ? "#f38a23" : "#ef701e";
      c.fill(ray);
      c.restore();
    }
    c.restore();
    const shine = smooth(2.43, 2.7, t) - smooth(2.85, 3.38, t);
    gleam(947, 645, 43 * shine, "#fffde8");
    gleam(1108, 785, 24 * shine, "#fffaf0");
    gleam(725, 842, 19 * shine, "#fffde8");
    gleam(303, 716, 14 + 9 * cos(3 * a + 0.18), "#ffcd4b");
    gleam(1453, 750, 19 + 12 * sin(2 * a), "#ffce53");
    gleam(1498, 707, 10 + 6 * sin(2 * a + 0.6), "#f5a02f");
  };
}

// 仅累计首屏可见时的播放时间，暂停后从原来的位置继续。
export function createBeeLoop(
  draw: (seconds: number) => void,
  clock: Pick<Window, "requestAnimationFrame" | "cancelAnimationFrame"> = window,
) {
  let frame: number | undefined;
  let previous: number | undefined;
  let elapsed = 0;

  const tick = (now: number) => {
    previous ??= now;
    // 每秒约 30 帧，避免卡顿后突然跳过整个拼合动作。
    if (now - previous >= 32) {
      elapsed = (elapsed + Math.min(now - previous, 100) / 1000) % period;
      previous = now;
      draw(elapsed);
    }
    frame = clock.requestAnimationFrame(tick);
  };
  return {
    play() {
      if (frame !== undefined) return;
      draw(elapsed);
      frame = clock.requestAnimationFrame(tick);
    },
    pause() {
      if (frame !== undefined) clock.cancelAnimationFrame(frame);
      frame = previous = undefined;
    },
  };
}

export function setupBeeStudio(root: HTMLElement, reduce: MediaQueryList) {
  const studio = root.querySelector<HTMLElement>(".hl-studio");
  const poster = studio?.querySelector("img");
  const canvas = studio?.querySelector("canvas");
  if (!studio || !poster || !canvas || !("IntersectionObserver" in window)) return;
  const context = canvas.getContext("2d");
  if (!context) return;

  let visible = false;
  let requested = false;
  let animation: ReturnType<typeof createBeeLoop> | undefined;
  const load = async () => {
    requested = true;
    try {
      animation = createBeeLoop(await createScene(context));
    } catch {
      // 图层不可用时保留同尺寸的静态插图。
      return;
    }
    update();
  };
  const update = () => {
    if (!visible || document.hidden || reduce.matches) {
      animation?.pause();
      if (reduce.matches) {
        canvas.hidden = true;
        poster.hidden = false;
      }
      return;
    }
    if (!animation) {
      if (!requested) void load();
      return;
    }
    animation.play();
    canvas.hidden = false;
    poster.hidden = true;
  };
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    update();
  }).observe(studio);
  reduce.addEventListener("change", update);
  document.addEventListener("visibilitychange", update);
}
