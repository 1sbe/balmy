# balmy

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

Operator guide (running, querying, testing, troubleshooting): [docs/OPERATING.md](docs/OPERATING.md). The stack is started with `bun run dev`; `index.ts` is unused.

This project attempts to predict nyse stock prices with math, federating different portions of the process with a graphQL supergraph/subgraph pattern. Each portion has a subgraph and a sqlite database. Users should be able to observe the entire supergraph transaction on a web dashboard, and run predictions by entering tickers.


Portion one-

-queries yahoo finance to get real life price data https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?range=${encodeURIComponent(period)}&interval=${encodeURIComponent(interval)}

Portion two-

-Runs price data gathered in portion one through a math engine. the math engine compiles the following c++ code into webassembly in production:

```
#include <emscripten.h>
#include <cstdio>
#include <cmath>
#include <cstdlib>
#include <cstring>

// ------------------------------------------------------------------
// Utility: random normal (Box-Muller) – uses rand() only
// ------------------------------------------------------------------
double rand_normal() {
    static int hasSpare = 0;
    static double spare;
    if (hasSpare) {
        hasSpare = 0;
        return spare;
    }
    double u, v, s;
    do {
        u = (rand() + 1.0) / (RAND_MAX + 1.0);
        v = (rand() + 1.0) / (RAND_MAX + 1.0);
        u = 2.0 * u - 1.0;
        v = 2.0 * v - 1.0;
        s = u * u + v * v;
    } while (s >= 1.0 || s == 0.0);
    double mul = sqrt(-2.0 * log(s) / s);
    spare = v * mul;
    hasSpare = 1;
    return u * mul;
}

// ------------------------------------------------------------------
// Complex number & DFTgi---
struct Complex { double re, im; };

static Complex* dft(const double* input, int N) {
    Complex* out = (Complex*)malloc(N * sizeof(Complex));
    for (int k = 0; k < N; ++k) {
        double sumRe = 0.0, sumIm = 0.0;
        for (int n = 0; n < N; ++n) {
            double angle = -2.0 * M_PI * k * n / N;
            sumRe += input[n] * cos(angle);
            sumIm += input[n] * sin(angle);
        }
        out[k] = {sumRe, sumIm};
    }
    return out;
}

static void topKIndices(const Complex* coeffs, int N, int K, int* indices) {
    double* mag = (double*)malloc(N * sizeof(double));
    for (int i = 0; i < N; ++i) mag[i] = coeffs[i].re * coeffs[i].re + coeffs[i].im * coeffs[i].im;

    for (int k = 0; k < K; ++k) {
        int maxIdx = 0;
        double maxMag = -1.0;
        for (int i = 0; i < N; ++i) {
            if (mag[i] > maxMag) {
                maxMag = mag[i];
                maxIdx = i;
            }
        }
        indices[k] = maxIdx;
        mag[maxIdx] = -1.0;
    }
    free(mag);
}

static void computeTrendSeries(
    const Complex* coeffs, const int* freqIdx, int topK, int length,
    int startT, int count, double* outSeries
) {
    for (int d = 0; d < count; ++d) {
        double t = (double)(startT + d);
        double sum = 0.0;
        for (int i = 0; i < topK; ++i) {
            int k = freqIdx[i];
            double angle = 2.0 * M_PI * k * t / length;
            sum += coeffs[k].re * cos(angle) - coeffs[k].im * sin(angle);
        }
        outSeries[d] = sum / length;
    }
}

// ------------------------------------------------------------------
// Exported function 1: deterministic DFT extrapolation
// ------------------------------------------------------------------
extern "C" {
EMSCRIPTEN_KEEPALIVE
double* predictPricesC(double* prices, int length, int days, int topK, int* out_len) {
    if (!out_len) return nullptr;
    if (length <= 0 || days <= 0 || topK <= 0) {
        *out_len = 0;
        return nullptr;
    }
    if (topK > length) topK = length;

    Complex* coeffs = dft(prices, length);
    int* freqIdx = (int*)malloc(topK * sizeof(int));
    topKIndices(coeffs, length, topK, freqIdx);

    double* pred = (double*)malloc(days * sizeof(double));
    computeTrendSeries(coeffs, freqIdx, topK, length, length, days, pred);

    free(coeffs);
    free(freqIdx);

    *out_len = days;
    return pred;
}

EMSCRIPTEN_KEEPALIVE
void freePredictions(double* ptr) { free(ptr); }
}

// ------------------------------------------------------------------
// Internal implementation: Ito MC in log-ratio space
// - Positive prices by construction
// - Optional mean reversion
// ------------------------------------------------------------------
static double* predictItoMC_impl(
    double* prices, int length, int days, int topK, int numPaths, int meanReversionOn,
    int* out_days, int* out_paths
) {
    if (!out_days || !out_paths) return nullptr;
    if (length < 2 || days <= 0 || topK <= 0 || numPaths <= 0) {
        *out_days = 0;
        *out_paths = 0;
        return nullptr;
    }
    if (topK > length) topK = length;

    constexpr double EPS = 1e-8;

    Complex* coeffs = dft(prices, length);
    int* freqIdx = (int*)malloc(topK * sizeof(int));
    topKIndices(coeffs, length, topK, freqIdx);

    double* trendHist = (double*)malloc(length * sizeof(double));
    computeTrendSeries(coeffs, freqIdx, topK, length, 0, length, trendHist);

    double* ratio = (double*)malloc(length * sizeof(double));
    for (int t = 0; t < length; ++t) {
        double px = prices[t];
        if (!std::isfinite(px) || px <= EPS) px = EPS;

        double tr = trendHist[t];
        if (!std::isfinite(tr) || tr <= EPS) tr = px;
        if (!std::isfinite(tr) || tr <= EPS) tr = EPS;

        double r = px / tr;
        if (!std::isfinite(r) || r <= EPS) r = 1.0;

        ratio[t] = r;
    }

    // Estimate increments in y_t = log(ratio_t)
    double sumDy = 0.0, sumDySq = 0.0;
    int nDy = 0;
    for (int i = 1; i < length; ++i) {
        double y0 = log(ratio[i - 1]);
        double y1 = log(ratio[i]);
        double dy = y1 - y0;
        if (std::isfinite(dy)) {
            sumDy += dy;
            sumDySq += dy * dy;
            nDy++;
        }
    }

    double mu = 0.0;
    double sigma = 0.01;
    if (nDy > 1) {
        mu = sumDy / nDy;
        double varDy = (sumDySq - nDy * mu * mu) / (nDy - 1);
        if (varDy < 0.0) varDy = 0.0;
        sigma = sqrt(varDy);
        if (!std::isfinite(sigma) || sigma < 1e-6) sigma = 0.01;
    }

    double sumY = 0.0;
    for (int i = 0; i < length; ++i) sumY += log(ratio[i]);
    double theta = sumY / length;
    if (!std::isfinite(theta)) theta = 0.0;
    double kappa = 0.15;

    double* trendFut = (double*)malloc(days * sizeof(double));
    computeTrendSeries(coeffs, freqIdx, topK, length, length, days, trendFut);

    double* allPaths = (double*)malloc(days * numPaths * sizeof(double));
    double y = log(ratio[length - 1]);
    if (!std::isfinite(y)) y = 0.0;

    for (int p = 0; p < numPaths; ++p) {
        double yp = y;
        for (int d = 0; d < days; ++d) {
            double z = rand_normal();
            if (meanReversionOn) {
                yp = yp + kappa * (theta - yp) + sigma * z;
            } else {
                yp = yp + mu + sigma * z;
            }

            double rr = exp(yp);
            if (!std::isfinite(rr) || rr <= EPS) rr = EPS;

            double tr = trendFut[d];
            if (!std::isfinite(tr) || tr <= EPS) {
                double last = prices[length - 1];
                if (!std::isfinite(last) || last <= EPS) last = EPS;
                tr = last;
            }

            double px = tr * rr;
            if (!std::isfinite(px) || px <= EPS) px = EPS;

            allPaths[p + d * numPaths] = px;
        }
    }

    free(coeffs);
    free(freqIdx);
    free(trendHist);
    free(ratio);
    free(trendFut);

    *out_days = days;
    *out_paths = numPaths;
    return allPaths;
}

// ------------------------------------------------------------------
// Exported Ito MC symbols
// 1) old ABI (7 args) predictItoMC
// 2) new ABI (8 args) predictItoMCv2 with mean reversion toggle
// ------------------------------------------------------------------
extern "C" {
EMSCRIPTEN_KEEPALIVE
double* predictItoMC(double* prices, int length, int days, int topK, int numPaths,
                     int* out_days, int* out_paths) {
    return predictItoMC_impl(prices, length, days, topK, numPaths, 1, out_days, out_paths);
}

EMSCRIPTEN_KEEPALIVE
double* predictItoMCv2(double* prices, int length, int days, int topK, int numPaths,
                       int meanReversionOn, int* out_days, int* out_paths) {
    return predictItoMC_impl(prices, length, days, topK, numPaths, meanReversionOn, out_days, out_paths);
}
}

// Force symbol retention
static double* (*force_predictItoMC_legacy)(double*, int, int, int, int, int*, int*) = predictItoMC;
static double* (*force_predictItoMC_v2)(double*, int, int, int, int, int, int*, int*) = predictItoMCv2;
static void (*force_freePredictions)(double*) = freePredictions;

// ------------------------------------------------------------------
// Original Monte Carlo functions (kept for compatibility)
// ------------------------------------------------------------------
double myFunction(double x) { return pow(x, 4) * exp(-x); }

double monteCarloEstimate(double lowBound, double upBound, int iterations) {
    double totalSum = 0.0;
    for (int i = 0; i < iterations; ++i) {
        double randNum = lowBound + (double(rand()) / RAND_MAX) * (upBound - lowBound);
        totalSum += myFunction(randNum);
    }
    return (upBound - lowBound) * totalSum / iterations;
}

extern "C" {
EMSCRIPTEN_KEEPALIVE
double runMonteCarlo(double l, double u, int it) { return monteCarloEstimate(l, u, it); }

EMSCRIPTEN_KEEPALIVE
double analyzePricesC(double* p, int len) {
    if (len <= 0) return 0;
    double s = 0;
    for (int i = 0; i < len; ++i) s += p[i];
    return s / len;
}
}

int main() {
    srand(12345);

    double dummy[2] = {100.0, 101.0};
    int outA = 0, outB = 0;

    analyzePricesC(dummy, 2);

    double* d2 = predictPricesC(dummy, 2, 1, 1, &outA);
    if (d2) freePredictions(d2);

    double* d3 = predictItoMC(dummy, 2, 1, 1, 2, &outA, &outB);
    if (d3) freePredictions(d3);

    double* d4 = predictItoMCv2(dummy, 2, 1, 1, 2, 0, &outA, &outB);
    if (d4) freePredictions(d4);

    printf("DFT + Ito Monte Carlo predictor ready.\n");
    volatile auto keep1 = force_predictItoMC_legacy;
    volatile auto keep2 = force_predictItoMC_v2;
    (void)keep1;
    (void)keep2;
    return 0;
}
```

Portion Three-

-Backtests the predictions, grades the backtests, grades past predictions against present day data (possibly on a one week and one month schedule)

Portion Four-

-Scans real world openly available info, (like sec/edgar, CVE Vulnerabilities, Open Weather, free news APIs), and flags which predictions are likely to disobey their predictions. (can be stubbed to start)
