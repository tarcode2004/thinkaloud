"""Offline evidence for the primary-speaker gate (not a test; run by hand, CPU only, ~10 min):

    CUDA_VISIBLE_DEVICES= .venv/bin/python tests/noise_sweep.py [server_vad|semantic_vad] [margin_db,...]

Mixtures from the repo's tests/fixtures (see test_noise_robustness.py): 32 runs per condition.
Bystander rows: user utterance, 3 s, user utterance with a bystander (two other utterances,
reverberant, low-passed, N dB down) starting 0.5 s before its end, then the bystander alone again.
Reported with the gate off and on: turns started by the bystander alone, and how late the user's
second turn was seen to end. User rows: the second utterance N dB quieter than the first; how much
of it still ends up inside a turn, relative to the gate being off."""
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from test_noise_robustness import SR, far, feed, gain, load, ms, room, sil  # noqa: E402

from ort.turn import GATE_DEFAULTS, TurnDetector  # noqa: E402

NAMES = ["done_en", "how_went", "price_told", "probe_answer", "probe_short", "seq_five", "no_poster", "dont_know",
         "what_again", "wander", "went_part2", "stacky_st_probe", "annoyed", "blank", "ready_de", "think_de"]


def cover(ev, lo, hi):
    c, st = 0, None
    for e in ev:
        if e.type == "speech_started":
            st = e.audio_ms
        elif e.type == "speech_stopped" and st is not None:
            c += max(0, min(hi, e.audio_ms) - max(lo, st))
            st = None
    return c


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "server_vad"
    margins = [float(m) for m in sys.argv[2].split(",")] if len(sys.argv) > 2 else [GATE_DEFAULTS["primary_margin_db"]]
    U = {n: load(n) for n in NAMES}
    N = len(NAMES)
    pairs = [(NAMES[i], NAMES[(i + k) % N]) for k in (3, 7) for i in range(N)]
    bys = [(NAMES[(i + 5) % N], NAMES[(i + 9) % N]) for i in range(N)] * 2
    tdc = {"type": mode, **({"eagerness": "low"} if mode == "semantic_vad" else {})}

    def det(m, gate=True):
        return TurnDetector(tdc, defaults={"primary_margin_db": m, "primary_gate": gate})

    for m in margins:
        print(f"=== {mode}, primary_margin_db {m:g}")
        for bdb in (-9, -12, -15, -20):
            for gate in (False, True):
                ph, ext, st_ = 0, [], {}
                for pr, by in zip(pairs, bys):
                    td = det(m, gate)
                    c = far(np.concatenate([U[by[0]], sil(0.3), U[by[1]]]), bdb)
                    x = np.concatenate([sil(1), U[pr[0]], sil(3), U[pr[1]], sil(8)])
                    t2 = len(x) - len(sil(8))
                    s0 = t2 - SR // 2
                    x[s0:s0 + len(c)] += c[:len(x) - s0]
                    x = room(np.concatenate([x, sil(2), c, sil(2)]))
                    ev = feed(td, x)
                    ph += len([e for e in ev if e.type == "speech_started" and e.detected_ms > ms(t2) + 800])
                    s2 = [e for e in ev if e.type == "speech_stopped" and e.audio_ms > ms(t2) - 3000]
                    ext.append((s2[0].audio_ms - ms(t2)) if s2 else 99999)
                    for k, v in td.stats.items():
                        st_[k] = st_.get(k, 0) + v
                ext = np.array(ext)
                print(f"  bystander {bdb:4d} dB, gate {'on ' if gate else 'off'}: bystander-only turns {ph:4d} | "
                      f"user's turn end seen late by: median {int(np.median(ext))} ms, p90 {int(np.percentile(ext, 90))}, "
                      f"max {ext.max()}; > 1 s in {(ext > 1000).sum()}/{len(ext)}"
                      + (f" | escapes {st_['escapes']}" if gate else ""))
        for q in (0, -3, -6, -9, -12, -15):
            cov = []
            for pr in pairs:
                x = np.concatenate([sil(1), U[pr[0]], sil(3)])
                n0 = len(x)
                b = gain(U[pr[1]], q)
                x = room(np.concatenate([x, b, sil(9)]))
                lo, hi = ms(n0), ms(n0 + len(b))
                cov.append(cover(feed(det(m), x), lo, hi) / max(1, cover(feed(det(m, False), x), lo, hi)))
            cov = np.array(cov)
            print(f"  user {q:4d} dB vs their first utterance: audio inside turns {cov.mean():.2f} of gate-off "
                  f"(worst run {cov.min():.2f}); runs losing > 10 %: {(cov < 0.9).sum()}/{len(cov)}")


if __name__ == "__main__":
    main()
