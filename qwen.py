import pyautogui
import ollama
import io
import time
import re
from PIL import Image


# ---------------------------------------------------------------------------
# System prompt -- sent as a separate "system" message so the model treats
# it as persistent instructions rather than part of the screenshot question.
#
# This is the single biggest improvement for accuracy.  By giving the model
# a clear identity, explicit rules for edge cases, and concrete examples of
# the exact output format, it follows instructions far more reliably.
# ---------------------------------------------------------------------------
SYSTEM_PROMPT = (
    "You are a screen activity classifier. "
    "You will receive a screenshot of a user's desktop. "
    "Your ONLY job is to classify the visible activity as PRODUCTIVE or PROCRASTINATION.\n\n"
    "Rules:\n"
    "- PRODUCTIVE: coding, writing, reading documentation, studying, work tools "
    "(IDE, terminal, Slack, Teams, email, spreadsheets, Notion, Google Docs)\n"
    "- PROCRASTINATION: social media feeds, gaming, entertainment videos, memes, online shopping\n"
    "- YouTube is PRODUCTIVE only if the video title is clearly educational or a tutorial\n"
    "- If you are unsure, lean towards PRODUCTIVE\n\n"
    "You MUST reply in EXACTLY this format and nothing else:\n"
    "VERDICT: PRODUCTIVE\n"
    "REASON: One short sentence\n\n"
    "Examples:\n"
    "VERDICT: PRODUCTIVE\n"
    "REASON: User is writing Python code in VS Code.\n\n"
    "VERDICT: PROCRASTINATION\n"
    "REASON: User is scrolling the Instagram feed.\n"
)

# ---------------------------------------------------------------------------
# User prompt -- kept intentionally short.  The detailed instructions live
# in the system prompt above.  "/no_think" is placed at the very end of
# the user message so that qwen3-vl recognises it as a directive to skip
# its internal <think> block, which speeds up inference and avoids parsing
# issues with the thinking tags.
# ---------------------------------------------------------------------------
USER_PROMPT = "Classify this screenshot. /no_think"


def analyze_screen_with_feedback():
    print("Starting process...")

    # 3-second delay so you can switch windows before the capture
    print("Waiting 3 seconds before capture...")
    time.sleep(3)

    # ------------------------------------------------------------------
    # Step 1 -- Capture and resize the screenshot
    # ------------------------------------------------------------------
    # 768px wide gives the model enough resolution to read window titles,
    # browser tabs, and video titles while still being fast to process.
    # (Previously 512 -- too small for the model to read text reliably.)
    # ------------------------------------------------------------------
    start_time = time.time()
    screenshot = pyautogui.screenshot()

    base_width = 768
    width_ratio = base_width / float(screenshot.size[0])
    new_height = int(float(screenshot.size[1]) * width_ratio)

    screenshot = screenshot.resize((base_width, new_height), Image.Resampling.LANCZOS)
    print(f"Screenshot captured & resized to {base_width}x{new_height} "
          f"in {time.time() - start_time:.2f}s")

    # ------------------------------------------------------------------
    # Step 2 -- Convert to JPEG bytes
    # ------------------------------------------------------------------
    # Quality 70 is a good balance: the model can read on-screen text,
    # but the file stays under ~100 KB so inference is not slowed down.
    # (Previously 40 -- too blurry for the model to read small text.)
    # ------------------------------------------------------------------
    buffer = io.BytesIO()
    screenshot.save(buffer, format="JPEG", quality=70)
    image_bytes = buffer.getvalue()
    print(f"Payload size: {len(image_bytes) / 1024:.1f} KB. Sending to AI...")

    try:
        # ------------------------------------------------------------------
        # Step 3 -- Send to the model with streaming enabled
        # ------------------------------------------------------------------
        # Key options:
        #   temperature: 0  -- deterministic output, no creative randomness
        #   num_predict: 200 -- enough tokens even if <think> tags sneak in
        # ------------------------------------------------------------------
        stream = ollama.chat(
            model="qwen3-vl",
            messages=[
                {
                    "role": "system",
                    "content": SYSTEM_PROMPT,
                },
                {
                    "role": "user",
                    "content": USER_PROMPT,
                    "images": [image_bytes],
                },
            ],
            stream=True,
            options={
                "num_predict": 200,
                "temperature": 0,
            },
        )

        print("\nAI Response:\n")

        full_response = ""
        for chunk in stream:
            part = chunk["message"]["content"]
            print(part, end="", flush=True)
            full_response += part

        # ------------------------------------------------------------------
        # Step 4 -- Parse the response (same robust logic as the backend)
        # ------------------------------------------------------------------
        # Strip <think> tags in case the model ignored /no_think
        cleaned = re.sub(r"<think>.*?</think>", "", full_response, flags=re.DOTALL).strip()

        verdict = "UNKNOWN"
        reason = cleaned

        if "VERDICT:" in cleaned.upper():
            parts = re.split(r"REASON:", cleaned, flags=re.IGNORECASE)
            verdict_part = re.split(r"VERDICT:", parts[0], flags=re.IGNORECASE)[-1].strip().upper()

            if "PRODUCTIVE" in verdict_part and "PROCRASTINATION" not in verdict_part:
                verdict = "PRODUCTIVE"
            elif "PROCRASTINATION" in verdict_part:
                verdict = "PROCRASTINATION"

            if len(parts) > 1:
                reason = parts[1].strip()

        # Fallback: keyword search if structured format was not used
        if verdict == "UNKNOWN":
            upper = cleaned.upper()
            if "PROCRASTINATION" in upper:
                verdict = "PROCRASTINATION"
            elif "PRODUCTIVE" in upper:
                verdict = "PRODUCTIVE"

        print(f"\n\nParsed Verdict: {verdict}")
        print(f"Parsed Reason:  {reason}")
        print("Done!")

    except Exception as e:
        print(f"\nError: {e}")
        print("Check if Ollama is running? (Try running 'ollama list' in terminal)")


if __name__ == "__main__":
    analyze_screen_with_feedback()
