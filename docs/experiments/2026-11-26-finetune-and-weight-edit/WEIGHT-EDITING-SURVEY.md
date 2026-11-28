# What others have done with weight editing, and what it means for the detector (T-2615, 2026-11-26)

Web research by three separate searches, primary sources where they could be fetched. Rows marked unverified were not confirmed on a primary page. Licences marked "?" were not checked.

## Vision and perception models

| Method | Model | What is edited | Reported result | Controls | Source |
|---|---|---|---|---|---|
| Rewriting prediction rules (Santurkar et al., NeurIPS 2021) | ImageNet CNNs | rank-one rewrite of one layer (details unverified) | not extracted | compared with local and global fine-tuning (unverified) | [arXiv 2112.01008](https://arxiv.org/abs/2112.01008) |
| WiSE-FT (CVPR 2022) | CLIP | interpolate zero-shot → fine-tuned | ViT-B/16 at α 0.4: ImageNet 80.5, shift average 63.5, vs full fine-tune 81.3 / 53.8 | full α sweep, both ends reported | [arXiv 2109.01903](https://arxiv.org/abs/2109.01903) |
| PAINT patching (NeurIPS 2022) | CLIP | interpolate after fine-tuning on a patch task | +15 to 60 points on 9 weak tasks, ImageNet within 1 point | accuracy on a held supported task | [arXiv 2208.05592](https://arxiv.org/abs/2208.05592) |
| Task arithmetic (ICLR 2023) | CLIP ViT | add or negate a task vector | negation drops the target task while control tasks stay near the pretrained level | control-task accuracy | [arXiv 2212.04089](https://arxiv.org/abs/2212.04089) |
| TIES-Merging (NeurIPS 2023) | ViT | trim, sign-elect, merge | +1.7 points over the best merge baseline; still below single fine-tunes | in- and out-of-domain tasks | [arXiv 2306.01708](https://arxiv.org/abs/2306.01708) |
| WiSE-OD (WACV 2026) | Faster R-CNN, FCOS, RetinaNet, YOLOv8 | interpolate COCO weights with infrared fine-tune, λ 0.5 | LLVIP-C mPC 56.4 → 75.1 | ZS, FT, LP, LP-FT, mean ± std; but λ tuned on test sets | [arXiv 2507.18925](https://arxiv.org/abs/2507.18925) |
| SWA for detection | several detectors | average 12 checkpoints of one run | about +1.0 COCO AP | same-trajectory averaging only | [arXiv 2012.12645](https://arxiv.org/abs/2012.12645) |
| TFA (ICML 2020) | Faster R-CNN | last-layer classifier and regressor only, rest frozen, 20x lower LR, cosine head | VOC split 1, 10-shot nAP50 56.0 vs full fine-tune 45.5; base AP50 80.8 → 78.4 | 30 random shot groups on VOC | [arXiv 2003.06957](https://arxiv.org/abs/2003.06957) |
| DeFRCN (ICCV 2021) | Faster R-CNN | full fine-tune with scaled backbone gradient | state of the art at the time | multiple seeds | [arXiv 2108.09017](https://arxiv.org/abs/2108.09017) |
| Multi-domain few-shot detection (ECCV 2022) | several | how many layers are tuned | plain fine-tuning on par or better; tuning more layers helps more the further the target domain is from pretraining | 10 domains, freezing ablations | [arXiv 2207.11169](https://arxiv.org/abs/2207.11169) |
| Weight imprinting (CVPR 2018), for detection (2020) | classifier, Faster R-CNN | new class row = mean normalised embedding | good initialisation for fine-tuning; detection numbers unverified | cosine head | [arXiv 1712.07136](https://arxiv.org/abs/1712.07136), [arXiv 2005.02641](https://arxiv.org/abs/2005.02641) |
| Neuron ablation of a spurious feature | CNN | ablate neurons that fire on spurious text | +4.9 points on the adversarial set | ablating random neurons helps much less | [arXiv 2201.11114](https://arxiv.org/abs/2201.11114) |

No published edit or merge of a GUI or screen-element detector was found. Screen2AX, OmniParser and the other GUI detectors are plain full fine-tunes.

### What this explains about our results

- **Interpolation needs a start that already does the task.** WiSE-FT, PAINT and WiSE-OD all start from a model that is competent at the target (zero-shot CLIP, a COCO detector on the same person and car classes). Ours starts at 0.027, so moving back toward it removes the only useful change. Our losing curve is what this literature predicts, not a surprise.
- **Freezing helps only near the pretraining domain.** TFA's head-only win is for new classes on a backbone trained on the same kind of images. The multi-domain benchmark finds that tuning more layers matters more the further the target is. COCO photographs to macOS screenshots is a long way, which fits full fine-tuning winning here.
- **The averaging that works for detectors is along one run** (SWA, EMA), not a soup of separately fine-tuned models.

## Image generation models

| Method | What is edited | Reported result | Controls and failure modes | Source |
|---|---|---|---|---|
| TIME | closed-form ridge update of cross-attention K and V (about 2.2% of parameters), 0.4 s | TIMED, SD 1.4: efficacy 88.1%, generality 69.0%, specificity 68.3% (unedited 90.1%) | λ trades generality for specificity; multi-edit specificity 47%; cannot add a concept the model cannot already draw | [arXiv 2303.08084](https://arxiv.org/abs/2303.08084) |
| UCE | same closed form plus a preservation set | Imagenette: erased classes 2.6%, others 79.8% (ESD-u 12.6% / 63.2%) | over about 100 erased artists interfere; at 500, FID 72.4 | [arXiv 2308.14761](https://arxiv.org/abs/2308.14761), MIT |
| ESD | gradient fine-tune, 1,000 steps | I2P nudity 796 → 134 images | stronger erasure costs more: η 10 removes 92% but cuts object accuracy 34% | [arXiv 2303.07345](https://arxiv.org/abs/2303.07345), MIT |
| ReFACT | rank-one edit of one CLIP text-encoder MLP (about 0.24%) | TIMED: efficacy 98.2%, generality 88.0%, specificity 79.2% | about 2 min per edit; about 200 test cases | [arXiv 2306.00738](https://arxiv.org/abs/2306.00738) |
| DiffQuickFix | closed-form edit of a text-encoder projection | claims about 1000x faster than fine-tuning (unverified) | a follow-up found the localisation fails on SD-XL and DeepFloyd | [arXiv 2310.13730](https://arxiv.org/abs/2310.13730), [2405.01008](https://arxiv.org/abs/2405.01008) |
| Concept Sliders | optimised low-rank direction | age slider interference 0.10 vs 0.33 for Prompt2Prompt | interference 0.36 without the disentanglement term | [arXiv 2311.12092](https://arxiv.org/abs/2311.12092) |
| Janus-Pro-1B depth patch | closed-form ridge rewrite of 2 MLP neurons (12,288 of 2.08B weights) | depth questions 68.8 → 100% and 55.5 → 99.2% on 128 synthetic scenes | other question types unchanged; ablating either half reverts; hash-pinned and revertible; self-published, synthetic scenes only | [HF model card](https://huggingface.co/dataphysician/janus-pro-1b-wsp-depth-patch) |

Not found: the Depth Anything V2 edge edit attributed to Tensor-Slayer. No peer-reviewed 2025-26 weight-space-programming edit of an image generator turned up.

## Decision models

| Source | What is edited | Reported result | Controls | Source |
|---|---|---|---|---|
| Sparks of weight-space programming | Kinetix PPO actor (3.5% of 171,664 weights); Qwen3.5-0.8B (131,072 weights in 64 MLP columns) | Kinetix 0/256 → 1,024/1,024; MATH-500 7.9 → 48.1% | none; the same approach did nothing on Gemma 270M (6.8 → 7.7%) | [blog](https://rikiyat.github.io/blog/weight-space-programming/) |
| Honnibal's critique | | the Qwen result used code and forward passes, not reading raw weights | | [blog](https://honnibal.dev/blog/astra-read-write-misleading) |
| WSP-Scope | agent edits on Qwen3.5 0.8B and 9B, 16 runs | up to +29.45 MATH-500; 6 of 16 runs kept the original weights | no baselines in the abstract | [arXiv 2611.09382](https://arxiv.org/abs/2611.09382) |
| dspy-wsp | writer edits the decision head, 25 forward passes | d1-600M 50.9 → 66.9% Typed Decisions | threshold refit alone gives +1.5 to 9.5; gain drops to +2.8 when the head may not be recomputed; depends on the writer | [blog](https://cmpnd.ai/blog/weight-space-programming-dspy.html) |
| Decision skill written into the weights | closed-form least squares on one MLP output matrix (262k weights), protection term, KL cap | tool choice 80 → 93.5%, "ready to act" 18 → 97.8% | LoRA reached 100% on both; random same-size edit dropped ARC to 52.5%; reworded prompts 5/11 vs 8 unedited, 9 LoRA | [blog](https://embedding.in/blog/a-decision-skill-written-into-the-weights) |
| Jevlar / Opper | circuits plus a fitted linear readout (0.69% of Qwen3.5-4B) | game score 2,150 → 3,604 ± 314 | hand-written teacher 4,450; trained ModernBERT 3,180 | [blog](https://opper.ai/blog/jevlar-weight-space-programming) |
| Tree-Ising | BF16 sign and exponent bit flips found by annealing | MATH-500 54.6% vs 51.7% agent edit | side effects not studied | [arXiv 2611.14210](https://arxiv.org/abs/2611.14210) |
| Santurkar et al. 2021 | rank-one update of one conv layer from 1 to 3 exemplars | corrects concept mappings (snow as road); overall accuracy drop at most 0.25% | beats fine-tuning that layer on side effects | [arXiv 2112.01008](https://arxiv.org/abs/2112.01008) |

Across these, edits win on a model with one measurable defect, by changing few weights. Wherever fine-tuning or LoRA was run as a baseline, it matched or beat the edit. Only one source ran a random same-size control.

## The check that decides it for our detector

Every closed-form edit above (TIME, UCE, ReFACT, the Janus patch, embedding.in) rewrites a linear map from features the model already computes to outputs. For a detector that is the class or score head: it can re-rank boxes the model already proposes, but cannot create boxes the model never proposes. Our scorer matches boxes regardless of role, so the start model's failure is not a labelling problem. Measured on the 54 frames, content area, roles ignored:

| Model | recall at conf 0.05 (the most it can find) | precision there | at conf 0.5 | at conf 0.7 |
|---|---|---|---|---|
| start weights θ0 | 0.380 (891 of 2,347) | 0.066 | recall 0.202, precision 0.366 | 0.109, 0.526 |
| fine-tuned folds | 0.944 | 0.170 | 0.857, 0.719 | 0.808, 0.810 |

So 62% of real controls get no box from the start model at any threshold. A head-only or closed-form edit from θ0 is capped at recall 0.38, well below the fine-tune's 0.86. Reaching the controls needs the encoder and box layers to change, which is what full fine-tuning does. This agrees with the vision literature (tuning more layers matters more the further the domain moves) and explains why our interpolation lost.

## What is worth trying next, with evidence behind it

1. **Recipe changes from the D-FINE authors and few-shot detection** (already in `PRIOR-ART.md`): backbone learning rate well below the head (DeFRCN-style), EMA along the run, LP-FT (head first, then everything). Each against full fine-tuning on the same folds, with several shot resamples per fold, as TFA does.
2. **A closed-form edit of the fine-tuned model's score head**, UCE-style with a preservation set, aimed at precision (785 false boxes at conf 0.5). Keys are decoder query features recorded on the training folds' false and true boxes. It must be fitted on training folds only, and checked with a no-op, a random same-budget edit, a head-only fine-tune with the same data, and per-role recall so nothing else moves. Its ceiling is a re-ranking of the boxes the fine-tuned model already proposes (recall at most 0.944).
3. **Weight imprinting** of the class rows from mean query features, as a baseline head initialisation only.

Not worth running: agent-search edits, bit flips and self-rewriting (large forward-pass budgets, results swing with the writer, easy to fit 32 images of noise), per-class bias or threshold edits (they do not change a class's ranking), and the prompt-path edits (D-FINE has no text conditioning).

Side finding: at confidence 0.7 the fine-tuned models already meet both goals in the content area (recall 0.808, precision 0.810), from the same predictions as the reported numbers.
