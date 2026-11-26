# Prior art for the fine-tune and weight-edit study (T-2578, 2026-11-26)

Gathered by web research after the first results. Claims marked unverified were not confirmed on a primary page. Licences and dates need a second look before anything is redistributed.

## What our own training loop gets wrong, measured against published recipes

Our `train_detector.py` uses one learning rate for every parameter, no warm-up, no EMA, no augmentation, and a fixed 10 epochs. The published D-FINE recipe differs on each:

| Setting | Published | Ours |
|---|---|---|
| Backbone learning rate | about 20 times lower than the rest: base 5e-4, backbone 2.5e-5 ([Peterande/D-FINE README](https://github.com/Peterande/D-FINE), Apache-2.0) | the same 1e-4 for all parameters |
| EMA of weights | decay 0.9998 with 500 warm-up steps (README); 0.9999 in the [paper](https://arxiv.org/pdf/2410.13842) | none |
| Learning-rate warm-up | 250 iterations | none |
| Augmentation | photometric distort, zoom-out, IoU crop, multi-scale, switched off for the last 4 epochs | none |
| Backbone batch norm | frozen by default in the [HF config](https://huggingface.co/docs/transformers/en/model_doc/d_fine) | not checked |
| Tiny datasets | a [150-image D-FINE fine-tune](https://datature.io/blog/real-time-object-detection-d-fine) ran about 400 epochs; [RF-DETR docs](https://rfdetr.roboflow.com/latest/learn/train/training-parameters/) suggest 100 to 200 epochs under 500 images with early stopping (one page version, unverified) | 10 epochs |

So the first training arms (F1 lower rate, F2 frozen backbone, F3 longer) were guesses. They are replaced below.

## Weight-space edits: what the literature says

- **Model soups** ([Wortsman et al.](https://arxiv.org/pdf/2203.05482), ICML 2022) work because fine-tuned models from one start sit in one basin. Our fold models share a start, so that holds. A greedy soup picks members by held-out score, so the selection set must differ from the reporting set. That is the leak we saw in W3.
- **WiSE-FT** interpolation toward the start helps robustness under distribution shift. [WiSE-OD](https://arxiv.org/html/2507.18925) applies it to detectors, but our start weights are not a robust generalist for real Mac screens, and our measured curve fell monotonically toward them.
- **Task arithmetic, TIES, DARE, Fisher merging:** no detector numbers found. Skipped.
- **Libraries:** mergekit and llm_souping target language models and have unclear licences. A plain soup is a few lines of averaging, which we already have.

Conclusion: nothing found supports another weight-space edit for this case. The better-supported levers are recipe changes.

## Starting points that already exist for GUI controls

| Model | What | Licence | Use |
|---|---|---|---|
| [UI-DETR-1](https://huggingface.co/racineai/UI-DETR-1) | RF-DETR Medium, class-agnostic UI boxes; self-reported 70.8 percent on its own web benchmark | MIT per model page | zero-shot baseline on our 54 frames |
| [GPA-GUI-Detector](https://huggingface.co/Salesforce/GPA-GUI-Detector) | UI element boxes, OmniParser ecosystem, no metrics on the card | MIT | second zero-shot baseline |
| [OmniParser v2 icon_detect](https://huggingface.co/microsoft/OmniParser-v2.0) | YOLOv8 on 67k web screenshots | AGPL (v3 reported MIT, unverified) | comparison only |
| [oneryalcin/ui-controls-rfdetr](https://huggingface.co/oneryalcin/ui-controls-rfdetr) | RF-DETR Medium on 599 screenshots, 91.6 percent recall at 0.2 on 52 held-out (self-reported) | unverified | closest data point to our data size |
| [Screen2AX](https://github.com/MacPaw/Screen2AX) | macOS-specific data and models | code MIT, data Apache-2.0, group model AGPL | already used for pretraining |

Their benchmarks are web pages or their own sets, so none predicts native macOS or BIOS screens. They must be scored on our frames with our scorer.

## Amendment 3: controls from the operator's weight-editing handoff (2026-11-26)

The handoff's control rules apply to the weight edits already run here, and to any later ones:

- **Random same-budget edit.** Interpolation moves every weight. The matching control adds a random direction with the same norm as the task vector (θ1 minus θ0) to θ0, at the same α values. Until our edits are compared with that, "interpolation hurts" says nothing about the task direction specifically.
- **No-op.** The α 1.0 arm already reproduces B0 exactly. Keep it in every report as the no-op row.
- **Proposer and verifier.** The α values and the soup were picked before scoring, and nothing was tuned on the test frames. Any search over edits from now on picks on a development split of apps and is scored once on frozen held-out apps. The 8 doubly-labelled frames stay out of all selection.
- **Count everything.** The report lists every arm, including losers and the leaking soup, with its run time and the bytes of each edited checkpoint.
- **Promote nothing.** No edited checkpoint replaces the baseline automatically.

## Revised plan (amendment 2 to the preregistration)

1. **Zero-shot comparators, no training:** UI-DETR-1 and GPA-GUI-Detector on the 54 frames, same scorer, content band, class-agnostic matching because they do not predict our four roles. These show whether our fine-tune adds anything over what exists.
2. **Replace F1 to F3 with recipe arms, one change each, cumulative only where stated:**
   - R1: backbone learning rate 20 times below the rest (head 1e-4, backbone 5e-6).
   - R2: R1 plus EMA, decay 0.9998, with warm-up.
   - R3: R2 plus learning-rate warm-up of 250 iterations.
   - R4: R3 plus photometric augmentation, off for the last 2 epochs.
   - R5: R4 with 40 epochs and early stopping on a validation split of apps not in the fold's test.
3. **Keep** the noise-floor repeats B0b and B0c, since they gate every verdict.
4. **Where they run:** the training machine's GPU (an AMD Strix Halo) reached the 85 C guard twice within about two minutes of training, and the 90 C guard once after about four minutes (64 to 93 C in one 16 s sample), so training arms move to a machine with cooling headroom. Prediction-only arms keep running there.
5. **Consider a maintained trainer** (the official D-FINE repo or DEIM) instead of extending our loop, if R1 to R5 show the loop is the limit. That changes the start weights, so it would be its own arm and is not assumed.
