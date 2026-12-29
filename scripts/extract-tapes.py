"""Makes the JSON fixtures the tests read, in the shape of recorded Rig cassettes.

The order, types, timing and sizes of the events are the recording's. What was in them is not: ids,
signatures, words, vectors and pictures are replaced, and requests are left out.

    python3 -I scripts/extract-tapes.py <rig checkout> <git ref> <output directory>

It only reads git objects, so the Rig checkout is never touched.
"""
import json, re, subprocess, sys
from pathlib import Path
import yaml

rig, ref, out = sys.argv[1], sys.argv[2], Path(sys.argv[3])
ROOT = 'crates/rig-cassette/fixtures/cassettes'

def tape(path):
    text = subprocess.run(['git', '-C', rig, 'show', f'{ref}:{ROOT}/{path}'], check=True, capture_output=True, text=True).stdout
    return list(yaml.safe_load_all(text))

SAID = {'transcript', 'delta', 'thinking', 'message'}
DROPPED = {'obfuscation', 'system_fingerprint', 'instructions', 'usage_metadata', 'expires_at', 'client_secret'}
IDS = re.compile(r'\b(event|item|resp|conv|sess|call|msg|toolu|req|chatcmpl)[_-](?=[A-Za-z0-9]*[0-9A-Z])[A-Za-z0-9]{8,}')
UUID = re.compile(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}')

class Scrub:
    """Gives equal ids equal names, so what refers to what is kept."""
    def __init__(self): self.names = {}
    def id(self, match):
        kind = match.group(1)
        return self.names.setdefault(match.group(0), f'{kind}_{sum(1 for name in self.names.values() if name.startswith(kind + "_")) + 1}')
    def words(self, text): return re.sub(r'[A-Za-z]+', 'word', text)
    def value(self, value, key=None, words=False):
        if isinstance(value, dict): return {k: self.value(v, k, words) for k, v in value.items() if k not in DROPPED}
        if isinstance(value, list): return [self.value(v, key, words) for v in value]
        if not isinstance(value, str): return value
        if key == 'signature': return value and 'a signature'
        if words and key in SAID: return self.words(value)
        return UUID.sub('a-uuid', IDS.sub(self.id, value))

def http(path, keep=lambda value: value, words=False):
    exchanges = []
    for e in tape(path):
        scrub = Scrub()
        clean = lambda text: json.dumps(keep(scrub.value(json.loads(text), words=words)), ensure_ascii=False, separators=(',', ':'))
        lines = e['then']['body'].split('\n')
        body = '\n'.join('data: ' + clean(line[6:]) if line.startswith('data: {') else line for line in lines) if len(lines) > 1 else clean(e['then']['body'])
        exchanges.append({'path': e['when']['path'], 'status': e['then']['status'], 'body': body})
    return {'shape': path, 'exchanges': exchanges}

def made_up_vectors(value):
    for row in value['data']: row['embedding'] = [row['index'] + 0.25, 0.5, -0.5, 1.0]
    return value

def bare_image(value):
    for row in value['data']: row['b64_json'] = '/9j/4AAQSkZJRgABAQAAAQABAAD/2Q=='  # the start and end of a JPEG
    return value

def realtime(path):
    frames, scrub = [], Scrub()
    for e in tape(path)[0]['then']['link']['tape']:
        frame = {'dir': e['dir'], 'ms': e['us'] // 1000}
        if 'text' in e:
            said = json.loads(e['text'])
            tool = 'arguments' in said['type']
            frame['frame'] = scrub.value({'type': said['type']} if said['type'].startswith('session.') else said, words=not tool)
            if e.get('media'): frame['bytes'] = e['media'][0]['bytes']
        elif 'open' in e: frame['open'] = True
        elif 'close' in e: frame['close'] = True
        frames.append(frame)
    return {'shape': path, 'frames': frames}

FIXTURES = {
    'openai-chat-tool-stream': lambda: http('openai/chat_tool_lifecycle_matrix/streaming_gpt4o_nested_model.yaml'),
    'openai-chat-cut-off-call': lambda: http('openai/chat_tool_truncation_matrix/streaming_gpt4o_low_agent.yaml'),
    'openai-embeddings': lambda: http('openai/embedding_matrix/dimensions_request.yaml', made_up_vectors),
    'openai-image': lambda: http('openai/image_params_matrix/additional_params_output_format_reaches_the_api.yaml', bare_image),
    'openai-image-refused': lambda: http('openai/image_params_matrix/additional_params_invalid_background_is_rejected.yaml'),
    'anthropic-tool-stream': lambda: http('anthropic/lifecycle_matrix/entry_log_order.yaml'),
    'anthropic-thinking-stream': lambda: http('anthropic/corpus_request_shape/thinking_streamed.yaml', words=True),
    'openai-realtime': lambda: realtime('openai/realtime_websocket/two_voice_turns_a_cut_and_a_tool_call.yaml'),
}
commit = subprocess.run(['git', '-C', rig, 'rev-parse', ref], check=True, capture_output=True, text=True).stdout.strip()
for name, make in FIXTURES.items():
    value = {'shaped_after': f'0xPlaygrounds/rig {commit}', **make()}
    (out / f'{name}.json').write_text(json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n')
    print(name, (out / f'{name}.json').stat().st_size)
