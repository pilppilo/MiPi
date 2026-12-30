# Research labs

This branch keeps research evidence. It is never merged into `main` or `mdist`, and nothing here is maintained.

## MIPI-273: what MiPi Bench reuses from Pi

`mipi-273-lab/` is the unpacked `mipi-273-lab.zip` that the owner supplied on 30 Dec 2026, unchanged.

- Zip SHA-256: `a7ad7537d21936281355bc281a9cfd91e9c2c2b111eb08521b0a06502bf83acc`
- Every file's SHA-256: `mipi-273-lab.sha256`. Check with `cd mipi-273-lab && sha256sum -c ../mipi-273-lab.sha256`.
- MiPi it measured: `629c849270e67a4da5b181830c92ca61257dc87d`, which this branch starts from.
- Pi it adapts: `earendil-works/pi` @ `6549fef836a13f6e9e8a073761c809616e5dd19a` (MIT, `mipi-273-lab/vendor/LICENSE-pi.txt`).
- Report and steps to repeat it: `mipi-273-lab/REPORT.md`. Its line saying that the zip still has to be attached to the issue is out of date: this branch replaces that.

`mipi-273-reproduction/`, when present, holds a later run of the same unchanged code by a second operator.
