"""Call the deployed gateway's owner route through its CLI, as the runbook's Check it does: the
owner's token comes from a file given for this run (FACTORY_GATEWAY_TOKEN_FILE), never a stored
one (#4175)."""
import json, os, subprocess, sys, time
ROOT = subprocess.run(['git', 'rev-parse', '--show-toplevel'], cwd=os.path.dirname(os.path.abspath(__file__)),
                      capture_output=True, text=True, check=True).stdout.strip()
if not os.environ.get('FACTORY_GATEWAY_URL'):
    sys.exit('Set FACTORY_GATEWAY_URL to the gateway\'s http://<address>:<port>; the runbook\'s '
             '"Where callers keep the address" says where it lives.')
if not os.environ.get('FACTORY_GATEWAY_TOKEN_FILE'):
    sys.exit('Set FACTORY_GATEWAY_TOKEN_FILE to a private file holding the owner\'s token for this '
             'run, as the runbook\'s "Check it" makes one, and remove it afterwards.')
ENV = dict(os.environ, FACTORY_GATEWAY_ROUTE='owner')
BIN = None
def _bin():
    global BIN
    if BIN is None:
        BIN = subprocess.run(['uv', 'run', '--frozen', '--project', 'endpoints/botcore/plugins/botcore-factory', 'which', 'factory-gateway'],
                             cwd=ROOT, env=ENV, capture_output=True, text=True, check=True).stdout.strip()
    return BIN
def call(cmd, args=None):
    argv = [_bin(), 'call', cmd] + (['--args', json.dumps(args)] if args else [])
    p = subprocess.run(argv, cwd=ROOT, env=ENV, capture_output=True, text=True)
    try:
        return json.loads(p.stdout)
    except ValueError:
        return {'success': False, 'error': {'code': 'NOT_JSON', 'message': (p.stdout + p.stderr)[-400:]}}
def remaining():
    d = call('gateway-status')
    return d['data']['rateLimit']['remaining'], d['data']['rateLimit']['resetAt']
if __name__ == '__main__':
    tests = json.loads(sys.argv[1])
    a0 = remaining(); a1 = remaining()
    print('status cost', a0[0] - a1[0], a1)
    for cmd, args in tests:
        a = remaining()[0]; t = time.time(); d = call(cmd, args); dt = time.time() - t; b = remaining()[0]
        print(f"{cmd} {json.dumps(args)} ok={d.get('success')} {(d.get('error') or {}).get('code','')} REST={a-b} {dt:.2f}s {len(json.dumps(d))}B")
