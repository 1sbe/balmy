import { HISTORY_RANGES, mergeSpans, pageTraces, summarizeGrades, waterfall } from "/model.js";
import { drawChart, hoverAt } from "/chart.js";

const $ = (id) => document.getElementById(id);
const MAX_SPANS = 5000;

const CANDLES = `candles(range: $range) { timestamp open high low close }`;

const HISTORY_QUERY = `
  query History($symbol: String!, $range: String!) {
    ticker(symbol: $symbol) { symbol ${CANDLES} }
  }`;

const QUERY = `
  query Forecast($symbol: String!, $range: String!, $lookback: Int, $days: Int, $topK: Int, $numPaths: Int, $meanReversion: Boolean) {
    ticker(symbol: $symbol) {
      symbol
      ${CANDLES}
      forecast(lookback: $lookback, days: $days, topK: $topK, numPaths: $numPaths, meanReversion: $meanReversion) {
        id basePrice dft bands { day p5 p50 p95 mean }
        flags { source }
      }
    }
  }`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---- prediction ------------------------------------------------------------

const selectedRange = () => HISTORY_RANGES.find((r) => r.value === $("range").value) ?? HISTORY_RANGES[4];

async function withStatus(buttons, message, work) {
  const status = $("status");
  buttons.forEach((b) => (b.disabled = true));
  status.className = "";
  status.textContent = message;
  try {
    await work();
  } catch (err) {
    status.className = "error";
    status.textContent = err.message;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

const actionButtons = () => [$("run"), $("fetch-history")];

function fetchHistory() {
  return withStatus(actionButtons(), "Fetching history through the supergraph…", async () => {
    const range = selectedRange();
    const { ticker } = await gql(HISTORY_QUERY, { symbol: $("ticker").value.trim(), range: range.value });
    chartState = null;
    setChart({ candles: ticker.candles, forecast: null });
    $("summary").textContent = `${ticker.symbol} · ${ticker.candles.length} daily candles over ${range.label}. Hover the chart for prices.`;
    $("status").textContent = "Done.";
  });
}

function runPrediction(event) {
  event.preventDefault();
  return withStatus(actionButtons(), "Running through the supergraph…", async () => {
    const range = selectedRange();
    const { ticker } = await gql(QUERY, {
      symbol: $("ticker").value.trim(),
      range: range.value,
      lookback: range.tradingDays,
      days: Number($("days").value),
      topK: Number($("topk").value),
      numPaths: Number($("paths").value),
      meanReversion: $("revert").checked,
    });

    const { candles, forecast } = ticker;
    // Show exactly the closes the engine saw
    setChart({ candles: candles.slice(-range.tradingDays), forecast });
    const last = forecast.bands.at(-1);
    $("summary").textContent =
      `${ticker.symbol} · prediction #${forecast.id} · learned from ${range.label} · last close ${forecast.basePrice.toFixed(2)} · ` +
      `day ${last.day}: median ${last.p50.toFixed(2)} (90% band ${last.p5.toFixed(2)}–${last.p95.toFixed(2)})`;
    $("status").textContent = "Done.";
  });
}

// ---- chart interaction -----------------------------------------------------

let chartState = null; // { candles, forecast, candlesticks }

const money = (v) => v.toFixed(2);

function render(hover = null) {
  drawChart($("chart"), chartState, hover);
  const tip = $("tooltip");
  if (!hover) {
    tip.hidden = true;
    return;
  }
  tip.replaceChildren(el("strong", "", hover.date));
  const rows =
    hover.kind === "history"
      ? [["Open", money(hover.open)], ["Close", money(hover.close)], ["High", money(hover.high)], ["Low", money(hover.low)]]
      : [
          [`Forecast day ${hover.day}`, ""],
          ["Median", money(hover.p50)],
          ["90% band", `${money(hover.p5)}–${money(hover.p95)}`],
          ["DFT", money(hover.dft)],
        ];
  for (const [label, value] of rows) tip.append(el("div", "", value ? `${label}: ${value}` : label));
  tip.hidden = false;
  const canvas = $("chart");
  const rect = canvas.getBoundingClientRect();
  const left = (hover.x / canvas.width) * rect.width;
  tip.style.left = `${left > rect.width / 2 ? left - tip.offsetWidth - 12 : left + 12}px`;
}

function setChart(patch) {
  chartState = { ...chartState, candlesticks: $("candles").checked, ...patch };
  render();
}

$("chart").addEventListener("mousemove", (e) => render(hoverAt($("chart"), chartState, e)));
$("chart").addEventListener("mouseleave", () => render());
$("candles").addEventListener("change", () => chartState && setChart({}));

// ---- live traces -----------------------------------------------------------

let spans = [];
let tracePage = 0;
let browsingSpans = null;

function renderTraces() {
  const root = $("traces");
  root.replaceChildren();
  const { traces, page, pages } = pageTraces(browsingSpans ?? spans, tracePage);
  tracePage = page;
  $("traces-newer").disabled = page === 0;
  $("traces-older").disabled = page >= pages - 1;
  $("traces-page").textContent = `Page ${page + 1} of ${pages}`;
  if (!traces.length) root.append(el("div", "meta", "No activity yet. Run a prediction."));

  for (const trace of traces) {
    const box = el("div", "trace");
    const head = el("div", "trace-head");
    head.append(
      el("span", "op", trace.operation ?? "Unnamed legacy operation"),
      el("span", "meta", `${trace.totalMs.toFixed(0)} ms · ${trace.status}`),
    );
    box.append(head);

    for (const row of waterfall(trace)) {
      const line = el("div", "bar-row");
      const track = el("div", "bar-track");
      const bar = el("div", `bar ${row.status === "error" ? "error" : (row.subgraph ?? row.kind)}`);
      bar.style.left = `${row.left}%`;
      bar.style.width = `${row.width}%`;
      track.append(bar);
      line.append(el("span", "", row.label), track, el("span", "meta", `${row.durationMs.toFixed(0)} ms`));
      box.append(line);
    }
    for (const message of trace.errors) box.append(el("div", "err-text", message));
    root.append(box);
  }
}

function addSpan(span) {
  if (spans.some((s) => s.spanId === span.spanId)) return;
  spans = mergeSpans(spans, [span], MAX_SPANS);
  renderTraces();
}

function connectLive() {
  const pill = $("live");
  const source = new EventSource("/events");
  source.onopen = async () => {
    pill.textContent = "live";
    pill.classList.add("on");
    try {
      const response = await fetch(`/api/traces?limit=${MAX_SPANS}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const history = await response.json();
      spans = mergeSpans(spans, history, MAX_SPANS);
    } catch {
      // history is optional; the live stream still works
    }
    renderTraces();
  };
  source.onerror = () => {
    pill.textContent = "reconnecting";
    pill.classList.remove("on");
  };
  source.onmessage = (e) => addSpan(JSON.parse(e.data));
  renderTraces();
}

$("traces-older").addEventListener("click", () => {
  if (!browsingSpans) browsingSpans = spans.slice();
  tracePage++;
  renderTraces();
});
$("traces-newer").addEventListener("click", () => {
  tracePage--;
  if (tracePage <= 0) browsingSpans = null;
  renderTraces();
});

// ---- track record ----------------------------------------------------------

async function gql(query, variables) {
  const res = await fetch("/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
  return json.data;
}

const pct = (v, digits = 1) => (v === null ? "–" : `${v.toFixed(digits)}%`);

async function loadGrades() {
  const { grades } = await gql(
    `query DashboardGrades { grades(limit: 50) { predictionId symbol horizonDays daysCompared mapeDft mapeMedian directionHit bandCoverage } }`,
  );
  const s = summarizeGrades(grades);
  $("record-summary").textContent = s.count
    ? `${s.count} grade(s) · median MAPE ${pct(s.avgMapeMedian)} · DFT MAPE ${pct(s.avgMapeDft)} · ` +
      `direction ${pct(s.directionAccuracy * 100, 0)} · in 90% band ${pct(s.avgBandCoverage * 100, 0)}`
    : "No graded predictions yet. Predictions are graded 7 and 30 days after they are made.";

  const body = document.querySelector("#grades tbody");
  body.replaceChildren();
  for (const g of grades) {
    const row = document.createElement("tr");
    const cells = [
      `#${g.predictionId}`, g.symbol, `${g.horizonDays}d`, g.daysCompared,
      pct(g.mapeDft, 2), pct(g.mapeMedian, 2), g.directionHit ? "hit" : "miss", pct(g.bandCoverage * 100, 0),
    ];
    cells.forEach((text, i) => {
      const td = el("td", i === 6 ? (g.directionHit ? "hit" : "miss") : "", String(text));
      row.append(td);
    });
    body.append(row);
  }
}

async function recordAction(label, work) {
  const status = $("record-status");
  status.className = "";
  status.textContent = `${label}…`;
  try {
    status.textContent = await work();
    await loadGrades();
  } catch (err) {
    status.className = "error";
    status.textContent = err.message;
  }
}

function runBacktest() {
  return recordAction("Backtesting", async () => {
    const { ticker } = await gql(
      `query Backtest($symbol: String!, $topK: Int, $numPaths: Int) {
         ticker(symbol: $symbol) {
           symbol
           backtest(horizon: 7, step: 10, topK: $topK, numPaths: $numPaths) {
             id folds { cutIndex } avgMapeMedian directionAccuracy avgBandCoverage
           }
         }
       }`,
      {
        symbol: $("ticker").value.trim(),
        topK: Number($("topk").value),
        numPaths: Math.min(Number($("paths").value), 300),
      },
    );
    const b = ticker.backtest;
    return (
      `${ticker.symbol} backtest #${b.id}: ${b.folds.length} folds · median MAPE ${pct(b.avgMapeMedian)} · ` +
      `direction ${pct(b.directionAccuracy * 100, 0)} · in 90% band ${pct(b.avgBandCoverage * 100, 0)}`
    );
  });
}

function gradeNow() {
  return recordAction("Grading", async () => {
    const { gradeDuePredictions: run } = await gql(
      `mutation DashboardGradeDuePredictions { gradeDuePredictions { grades { predictionId } errors } }`,
    );
    const errors = run.errors.length ? ` · ${run.errors.length} error(s): ${run.errors.join(" | ")}` : "";
    return `Graded ${run.grades.length} new prediction horizon(s)${errors}`;
  });
}

$("backtest").addEventListener("click", runBacktest);
$("grade").addEventListener("click", gradeNow);
loadGrades().catch((err) => {
  $("record-status").className = "error";
  $("record-status").textContent = err.message;
});

$("predict-form").addEventListener("submit", runPrediction);
$("fetch-history").addEventListener("click", fetchHistory);
for (const r of HISTORY_RANGES) $("range").append(new Option(r.label, r.value, false, r.value === "1y"));
connectLive();
