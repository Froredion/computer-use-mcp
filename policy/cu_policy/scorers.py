"""Scorers: given an instruction and an example's candidates, a score per candidate.

- LexicalScorer: word overlap between the instruction and each candidate's text, standard library
  only. The no-training baseline every learned scorer has to beat.
- CrossEncoderScorer: a MiniLM cross-encoder reading (instruction, candidate text) pairs, either
  pretrained or fine-tuned by train_text_scorer.py. Needs torch and transformers.
"""
import re

STOP = {"the", "a", "an", "to", "on", "in", "of", "and", "into", "for", "with", "at", "this", "that",
        "click", "press", "tap", "select", "choose", "open", "button", "field", "tab", "link", "menu"}


def words(text):
    return [w for w in re.findall(r"[a-z0-9]+", text.lower())]


def content_words(text):
    return [w for w in words(text) if w not in STOP]


class LexicalScorer:
    name = "lexical"

    def score(self, instruction, candidates):
        want = content_words(instruction)
        all_words = set(words(instruction))
        scores = []
        for c in candidates:
            label = c["text"].split(" | ")
            own = set(content_words(label[0])) if label else set()
            every = set(words(c["text"]))
            s = sum(2.0 for w in want if w in own) + sum(1.0 for w in want if w in every and w not in own)
            # Role words ("tab", "button") break ties
            s += 0.25 * sum(1 for w in all_words if w in STOP and w in every)
            if not want:
                s = 0.0
            # Prefer elements whose label is mostly the instruction's words (exact over contains)
            if own:
                s += 0.5 * len(own & set(want)) / len(own)
            scores.append(s)
        return scores


class CrossEncoderScorer:
    name = "cross-encoder"

    def __init__(self, model_dir, device=None, max_length=96):
        import torch
        from transformers import AutoModelForSequenceClassification, AutoTokenizer
        self.torch = torch
        self.device = device or ("mps" if torch.backends.mps.is_available() else "cpu")
        self.tok = AutoTokenizer.from_pretrained(model_dir)
        self.model = AutoModelForSequenceClassification.from_pretrained(model_dir, num_labels=1).to(self.device).eval()
        self.max_length = max_length

    def score(self, instruction, candidates):
        if not candidates:
            return []
        with self.torch.no_grad():
            enc = self.tok([instruction] * len(candidates), [c["text"] for c in candidates], padding=True,
                           truncation=True, max_length=self.max_length, return_tensors="pt").to(self.device)
            return self.model(**enc).logits.squeeze(-1).float().cpu().tolist()
