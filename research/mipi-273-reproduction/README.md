# Second run of the MIPI-273 lab, 30 Dec 2026

The unchanged lab, on another Linux VM, from fresh clones of the two pinned commits. `vendor.ts` regenerated the vendored files byte for byte; 19 of 19 tests passed; `verify.ts` ended with "Every control behaved." in 3 min 27 s.

- `verify.txt`: the printed report. `results/`: every raw sample.
- `recalculate.py`: recomputes each paired median and range from the raw samples without the lab's code (`python3 recalculate.py results ../mipi-273-lab/results ../mipi-273-lab/results-rebuilt`).

This is Linux only. Windows has not been run.
