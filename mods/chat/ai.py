"""glass: one short answer from a small OpenAI model, for the chat's session names and
next-step suggestions. Usage: ai.py SYSTEM USER -> prints the reply text.
The key is read from OPENAI_API_KEY, else from ~/Documents/github/contentgen/.env; never printed."""
import json, os, sys, urllib.request

MODEL = os.environ.get("GLASS_AI_MODEL", "gpt-5.4-mini")
ENV_FILE = os.path.expanduser("~/Documents/github/contentgen/.env")


def key():
    k = os.environ.get("OPENAI_API_KEY")
    if k:
        return k
    try:
        for line in open(ENV_FILE):
            line = line.strip()
            if line.startswith("export "):
                line = line[7:]
            if line.startswith("OPENAI_API_KEY="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    sys.exit("no OpenAI key")


def main():
    system, user = sys.argv[1], sys.argv[2]
    body = {"model": MODEL, "input": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "reasoning": {"effort": "low"}, "max_output_tokens": 400}
    req = urllib.request.Request("https://api.openai.com/v1/responses", data=json.dumps(body).encode(),
                                 headers={"Authorization": "Bearer " + key(), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            d = json.load(r)
    except urllib.error.HTTPError as e:
        sys.exit(f"OpenAI error {e.code}")
    out = "".join(c.get("text", "") for o in d.get("output", []) if o.get("type") == "message" for c in o.get("content", []))
    print(out.strip())


main()
