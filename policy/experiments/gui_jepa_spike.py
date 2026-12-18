"""Phase-3 spike: run the released GUI-JEPA pipeline on one computer-use-mcp trace observation.

Maps our accessibility tree to GUI-JEPA's candidate format, runs the full deployed path
(ViT-L -> predictor + structural head -> MiniLM matcher -> click reranker) and times each part.
The weights were trained on Android only, so the picks are a sanity check, not a result.

  python spike.py --code DIR --ckpt DIR --obs obs/000001 --goal "..." [--device mps] [--bf16] [--n 30]
"""
import argparse
import json
import os
import statistics
import sys
import time

import numpy as np
import torch
from PIL import Image

ap = argparse.ArgumentParser()
ap.add_argument("--code", required=True)
ap.add_argument("--ckpt", required=True)
ap.add_argument("--obs", required=True, help="trace observation prefix (without .jpg/.json)")
ap.add_argument("--goal", required=True)
ap.add_argument("--device", default="mps")
ap.add_argument("--bf16", action="store_true")
ap.add_argument("--n", type=int, default=30)
args = ap.parse_args()
sys.path.insert(0, args.code)
from gui_jepa.actions import A_DIM, build_candidate_actions, kind_id  # noqa: E402
from gui_jepa.clip_text import CLIPTextEncoder  # noqa: E402
from gui_jepa.models import LatentPredictor, StructuralHead, CrossEncoderMatcher, DEFAULT_MATCHER, load_encoder  # noqa: E402
from gui_jepa.rankers import load_reranker, click_cand_aux  # noqa: E402
from gui_jepa.roi import batch_roi, roi_pool  # noqa: E402

ED = 1024
MEAN = torch.tensor([0.485, 0.456, 0.406]).view(3, 1, 1)
STD = torch.tensor([0.229, 0.224, 0.225]).view(3, 1, 1)
dev = torch.device(args.device)
dtype = torch.float32  # bf16 runs through autocast


def sync():
    if dev.type == "mps":
        torch.mps.synchronize()
    elif dev.type == "cuda":
        torch.cuda.synchronize()


sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from cu_policy.candidates import candidates  # noqa: E402


# ---------------------------------------------------------------- load
t_load = time.perf_counter()
ck_dir = args.ckpt
vit = load_encoder(os.path.join(ck_dir, "encoder", "encoder_1.pt"), device=dev)
clip = CLIPTextEncoder(device=dev)
predictor = LatentPredictor(embed_dim=ED, action_dim=A_DIM + ED, num_patches_side=14, depth=3).to(dev)
wm_head = StructuralHead(zdim=ED, cond_extra=A_DIM + ED).to(dev)
matcher = CrossEncoderMatcher(dev, DEFAULT_MATCHER, lm_dir=os.path.join(ck_dir, "policy", "matcher_lm")).to(dev)
ck = torch.load(os.path.join(ck_dir, "policy", "heads.pt"), map_location=dev)
wm_head.load_state_dict(ck["wm_head"])
matcher.head.load_state_dict(ck["matcher_head"])
predictor.load_state_dict(ck["predictor"])
reranker = load_reranker(os.path.join(ck_dir, "click_reranker"), dev)
for m in (vit, predictor, wm_head, matcher, reranker):
    m.eval()
load_s = time.perf_counter() - t_load

obs = json.load(open(args.obs + ".json"))
cands = candidates(obs["tree"], obs["geometry"]["logical"])
step = {"cand_bounds": torch.tensor([c["bounds"] for c in cands]).reshape(-1, 4),
        "cand_flags": torch.tensor([c["flags"] for c in cands]).reshape(-1, 4)}
ctexts = [c["text"] for c in cands]
goal_emb = clip.encode([args.goal])[0].float()


@torch.no_grad()
def run_step():
    seg, t = {}, [time.perf_counter()]

    def tick(name):
        sync()
        now = time.perf_counter()
        seg[name] = (now - t[0]) * 1e3
        t[0] = now

    im = Image.open(args.obs + ".jpg").convert("RGB").resize((224, 224))
    x = ((torch.from_numpy(np.array(im)).permute(2, 0, 1).float() / 255.0 - MEAN) / STD).unsqueeze(0)
    tick("decode_resize")
    feats = vit.forward_features(x.to(dev, dtype=dtype))
    z_t = (feats[:, 1:, :] if feats.size(1) == 197 else feats)[0].float()
    tick("encode_vit")
    acts, metas = build_candidate_actions(step)
    N = acts.size(0)
    kinds = torch.tensor([kind_id(m) for m in metas], device=dev)
    rz = batch_roi(z_t.cpu(), metas, step["cand_bounds"]).to(dev)
    for j, m in enumerate(metas):
        if m.get("cand") is None:
            rz[j].zero_()
    acts_full = torch.cat([acts.to(dev), rz], -1)
    tick("build_cands")
    z_pred = z_t.unsqueeze(0) + predictor(z_t.unsqueeze(0).expand(N, -1, -1).to(dtype), acts_full.to(dtype)).float()
    roi_pred = torch.stack([roi_pool(z_pred[j], step["cand_bounds"][m["cand"]].tolist()) if m.get("cand") is not None
                            else z_pred[j].mean(0) for j, m in enumerate(metas)])
    cond = torch.cat([goal_emb, torch.zeros(A_DIM + ED, device=dev)]).unsqueeze(0).expand(N, -1)
    total = wm_head(roi_pred.to(dtype), z_pred.mean(1).to(dtype), cond.to(dtype), kinds).float()
    tick("predictor_head")
    elem = [j for j, m in enumerate(metas) if m.get("cand") is not None]
    if elem:
        total = total.clone()
        total[torch.tensor(elem, device=dev)] += matcher(args.goal, [ctexts[metas[j]["cand"]] for j in elem]).float()
    tick("matcher")
    best = int(total.argmax())
    cjs = [j for j, m in enumerate(metas) if m["kind"] == "click"]
    if metas[best]["kind"] == "click" and len(cjs) >= 2:
        aux = torch.tensor([click_cand_aux(step["cand_bounds"][metas[j]["cand"]], step["cand_flags"][metas[j]["cand"]]) for j in cjs], device=dev)
        r = reranker(args.goal, [ctexts[metas[j]["cand"]] for j in cjs], aux).float()
        rrz = (r - r.mean()) / (r.std() + 1e-6)
        final = total[torch.tensor(cjs, device=dev)] + rrz
        if float(rrz[int(final.argmax())] - rrz[cjs.index(best)]) > 1.0:
            best = cjs[int(final.argmax())]
    tick("click_reranker")
    return seg, total, metas, best


import contextlib
ac = (lambda: torch.autocast(device_type=dev.type, dtype=torch.bfloat16)) if args.bf16 else contextlib.nullcontext
with ac():
    for _ in range(5):
        run_step()
    runs = [run_step() for _ in range(args.n)]
segs = {k: round(statistics.median(r[0][k] for r in runs), 1) for k in runs[0][0]}
tot = sorted(sum(r[0].values()) for r in runs)
_, total, metas, best = runs[-1]
sorted_idx = total.argsort(descending=True)[:5].tolist()
top = total.topk(2).values.tolist()


def describe(j):
    m = metas[j]
    return f"{m['kind']} [{ctexts[m['cand']]}]" if m.get("cand") is not None else m["kind"] + (f" {m['dir']}" if m.get("dir") else "")


print(json.dumps({
    "device": args.device, "bf16": args.bf16, "load_s": round(load_s, 1),
    "candidates": len(cands), "actions": len(metas),
    "step_ms_p50": round(statistics.median(tot), 1), "step_ms_p90": round(tot[int(0.9 * (len(tot) - 1))], 1),
    "segments_ms_p50": segs,
    "peak_mem_GB": round(torch.mps.driver_allocated_memory() / 2 ** 30, 2) if dev.type == "mps" else None,
    "goal": args.goal, "pick": describe(best), "margin_top2": round(top[0] - top[1], 2),
    "top5": [describe(j) for j in sorted_idx],
}, indent=1))
