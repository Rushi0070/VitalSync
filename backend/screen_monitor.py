import time
import pyautogui
import ollama
from io import BytesIO

def analyze_screen():
    print("📸 Capturing screen...")
    
    # 1. Capture Screenshot
    try:
        screenshot = pyautogui.screenshot()
        
        # Convert to bytes for the model
        img_buffer = BytesIO()
        screenshot.save(img_buffer, format='PNG')
        img_bytes = img_buffer.getvalue()

        # 2. Define the Prompt
        prompt = """
        Analyze this screenshot of a computer desktop. 
        Determine if the user is being 'PRODUCTIVE' (coding, reading documentation, writing, emails) 
        or 'PROCRASTINATING' (watching entertainment videos, social media, gaming).
        
        Reply with JSON format only:
        {
            "status": "PRODUCTIVE" or "PROCRASTINATING",
            "reason": "short explanation",
            "app_visible": "guess the app name"
        }
        """

        # 3. Send to Local LLaVA Model
        print("🧠 Analyzing with LLaVA...")
        response = ollama.chat(model='llava', messages=[
            {
                'role': 'user',
                'content': prompt,
                'images': [img_bytes]
            }
        ])
        
        # 4. Print Result
        print("------------------------------------------------")
        print(response['message']['content'])
        print("------------------------------------------------")
        
    except Exception as e:
        print(f"Error: {e}")

if __name__ == "__main__":
    print("🚀 Screen Monitor Started (CTRL+C to stop)")
    print("Make sure you have Ollama installed and run 'ollama pull llava'")
    try:
        while True:
            analyze_screen()
            time.sleep(10) # Wait 10 seconds
    except KeyboardInterrupt:
        print("Stopped.")