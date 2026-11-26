# Preregistration: does a better fine-tune or a weight edit beat the baseline on real Mac screens?

Written 2026-11-26 before any arm below was run. Task T-2558. The operator's order: "treat this like an actual data science experiment" before the next post.

## Question

Our detector (D-FINE small, tiled) is fine-tuned on real frames from one Mac and scored on frames from apps it never trained on. Does changing how it is fine-tuned, or editing its weights afterwards, raise recall at the precision we need?

## Fixed

- **Frames and labels:** the 54 labelled real frames captured from the target Mac (`truth_real54.json`, kept private because the frames show a real desktop). First labels only. Four roles: AXButton, AXLink, AXTextArea, AXDisclosureTriangle.
- **Folds:** the same 3 app-grouped folds as the baseline (`real54_folds/fold0..2`). A frame is only ever scored by a model that did not train on its app.
- **Start weights θ0:** `out_ft` (GroundCUA pretrain, then Screen2AX fine-tune). Every arm starts here.
- **Scoring:** `score_boxes` at IoU 0.5 with the confidence sweep, content band 0.05 to 0.92 of frame height (`region_filter`), predictions pooled over the 3 folds.
- **Inference:** tiled, 1024 px, 20 percent overlap, fp16, same decode threshold. Latency is unchanged by any arm here (same architecture), and is not re-measured except for arm F2 if it changes parameters trained.

## Metric

- **Primary:** recall at precision at least 0.70, content area, pooled over folds, read off the confidence sweep by linear interpolation. Higher is better.
- **Secondary:** whole-frame recall and precision at confidence 0.5. Recall at precision at least 0.80.
- **Not used to pick a winner:** anything on the 8 doubly-labelled frames (too few) and anything scored by a model that trained on the frame's app.

## Arms (one variable each, all from θ0)

| id | what changes | cost |
|---|---|---|
| B0 | Baseline: AdamW, lr 1e-4, all parameters, 10 epochs. Existing checkpoints. | done |
| B0b, B0c | B0 repeated twice, same recipe. This is the noise floor from GPU nondeterminism and tile order. | 2 runs of 3 folds |
| W1a, W1b, W1c | **Weight edit, no training.** Interpolate θ(α) = θ0 + α (θ1 minus θ0), where θ1 is the B0 fold checkpoint. α = 0.25, 0.5, 0.75 (WiSE-FT style). | predict only |
| W1d | **Positive control, added after W1a was scored.** α = 1.0 must reproduce B0 exactly (θ0 + 1.0 × (θ1 minus θ0) = θ1). If it does not, the edit pipeline is broken and no W arm counts. Added because W1a came in at 0.066 against B0's 0.862, which is large enough to need a control before it is believed. | predict only |
| W2a, W2b | **Weight edit, extrapolation.** Same formula with α = 1.25 and 1.5 (task-vector scaling). | predict only |
| W3 | **Weight edit, soup.** Average the three fold checkpoints (θ1 of fold 0, 1, 2) and score on every fold. Leaks: each fold's test apps were in the other two folds' training data. Reported as an upper bound only, never as a win. | predict only |
| F1 | Lower learning rate: lr 3e-5, all else as B0. | 3 folds |
| F2 | Freeze the backbone; train the decoder and heads only. | 3 folds |
| F3 | Longer schedule: 20 epochs, all else as B0. | 3 folds |
| F4 | Parameter-efficient (LoRA on attention projections) if `peft` installs under `--target` without touching the system venv; otherwise not run and reported as not run. | 3 folds |

## Decision rule (fixed now)

An arm beats B0 only if both hold: (1) the paired bootstrap over apps (2000 resamples, apps resampled with all their frames) puts the 95 percent interval of the difference in the primary metric above zero, and (2) the difference is larger than the largest gap between B0, B0b and B0c. Otherwise the report says "no gain". With 54 frames from one Mac this is a weak test, and the report says so beside every number.

## Reporting rules

- Every arm is reported, including losers, with its config printed from the running job (resolved learning rate, frozen parameter count, epochs, α).
- The resolved Python, torch and ROCm versions and the GPU identity go in each receipt (Fleet Law 7).
- Nothing here is a release claim. No arm runs on the 8 doubly-labelled frames to choose anything.
- A negative result is the expected outcome for several arms and is published as such.
- Training and interpolation run on the training machine (an AMD Strix Halo integrated GPU) through the existing staged tool, with the GPU-idle gate and the 85 C watcher. Predict-only arms can also run on CPU at low priority.

## Tools to write first (tests before use)

1. `scripts/ui_eval/weight_edit.py`: interpolate, extrapolate and soup safetensors checkpoints; refuses mismatched keys or shapes; copies config and class files; records α and the two source hashes.
2. `scripts/ui_eval/paired_bootstrap.py`: the decision rule above, from two prediction files and the truth file.
3. `scripts/ui_eval/recall_at_precision.py`: the primary metric from a sweep.
