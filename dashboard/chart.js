import { chartScale, hoverInfo, priceExtent } from "/model.js";

const PAD = 28;
const UP = "#4cd08a";
const DOWN = "#ff6b6b";

export function makeScale(canvas, state) {
  const count = state.candles.length + (state.forecast ? state.forecast.bands.length : 0);
  const { min, max } = priceExtent(state);
  return chartScale({ min, max, count, width: canvas.width, height: canvas.height, pad: PAD });
}

/** Hover details for a mouse event, accounting for the canvas being scaled by CSS. */
export function hoverAt(canvas, state, event) {
  if (!state) return null;
  const rect = canvas.getBoundingClientRect();
  const x = ((event.clientX - rect.left) / rect.width) * canvas.width;
  const info = hoverInfo({ x, scale: makeScale(canvas, state), candles: state.candles, forecast: state.forecast });
  return { ...info, x: makeScale(canvas, state).x(info.index) };
}

/** Draws history (line or candlesticks), the forecast band and an optional hover crosshair. */
export function drawChart(canvas, state, hover = null) {
  const ctx = canvas.getContext("2d");
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  if (!state || !state.candles.length) return;

  const { candles, forecast, candlesticks } = state;
  const scale = makeScale(canvas, state);
  const offset = candles.length - 1; // forecast day d sits at index offset + d
  const lastClose = candles.at(-1).close;

  const line = (points, color, dash = []) => {
    ctx.beginPath();
    ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    points.forEach(([i, v], k) => (k ? ctx.lineTo(scale.x(i), scale.y(v)) : ctx.moveTo(scale.x(i), scale.y(v))));
    ctx.stroke();
    ctx.setLineDash([]);
  };

  if (forecast) {
    ctx.beginPath();
    forecast.bands.forEach((b, k) => ctx[k ? "lineTo" : "moveTo"](scale.x(offset + b.day), scale.y(b.p95)));
    [...forecast.bands].reverse().forEach((b) => ctx.lineTo(scale.x(offset + b.day), scale.y(b.p5)));
    ctx.closePath();
    ctx.fillStyle = "rgba(199,146,234,0.2)";
    ctx.fill();
  }

  if (candlesticks) {
    const slot = (width - 2 * PAD) / Math.max(candles.length + (forecast?.bands.length ?? 0) - 1, 1);
    const bodyW = Math.max(Math.min(slot * 0.7, 14), 1);
    candles.forEach((c, i) => {
      const x = scale.x(i);
      const color = c.close >= c.open ? UP : DOWN;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, scale.y(c.high));
      ctx.lineTo(x, scale.y(c.low));
      ctx.stroke();
      const top = scale.y(Math.max(c.open, c.close));
      ctx.fillRect(x - bodyW / 2, top, bodyW, Math.max(scale.y(Math.min(c.open, c.close)) - top, 1));
    });
  } else {
    line(candles.map((c, i) => [i, c.close]), "#4cc2ff");
  }

  if (forecast) {
    line([[offset, lastClose], ...forecast.bands.map((b) => [offset + b.day, b.p50])], "#c792ea");
    line([[offset, lastClose], ...forecast.dft.map((v, d) => [offset + d + 1, v])], UP, [6, 4]);
  }

  ctx.font = "12px system-ui";
  [["history", "#4cc2ff"], ["MC median", "#c792ea"], ["DFT", UP]].forEach(([label, color], k) => {
    ctx.fillStyle = color;
    ctx.fillText(label, 36 + k * 90, 16);
  });

  if (hover) {
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hover.x, PAD / 2);
    ctx.lineTo(hover.x, height - PAD / 2);
    ctx.stroke();
  }
}
