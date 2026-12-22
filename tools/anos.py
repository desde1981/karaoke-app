#!/usr/bin/env python3
"""Descobre o ano de lançamento de cada música do catálogo (para as épocas: anos 60, 70, 80…).

Consulta a base pública de músicas MusicBrainz (data do primeiro lançamento de cada gravação) e guarda o que achou em
tools/anos-cache.json, para continuar de onde parou na próxima vez. No fim gera
catalogo/anos.json  ->  {"código": ano}.

- O ano escolhido é o mais antigo encontrado entre as gravações do mesmo artista (regravações e coletâneas têm datas mais novas).
- Músicas não encontradas recebem o ano típico do artista, quando a carreira dele é curta.
- Correções manuais em tools/anos.txt têm prioridade:  "01234 = 1987"  ou  "Nome do Artista = 1975".

Uso: python3 tools/anos.py [minutos_max]
"""
import json, os, re, sys, time, threading, unicodedata, urllib.request, urllib.parse
from statistics import median

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INI = os.path.join(ROOT, 'catalogo', 'musicas.ini')
CACHE = os.path.join(ROOT, 'tools', 'anos-cache.json')
OUT = os.path.join(ROOT, 'catalogo', 'anos.json')
MANUAL = os.path.join(ROOT, 'tools', 'anos.txt')
UA = 'KaraokeCatalogo/1.0 ( https://github.com/desde1981/karaoke-app )'
NOW = time.gmtime().tm_year
LIMIT = time.time() + 60 * float(next((a for a in sys.argv[1:] if re.fullmatch(r'[\d.]+', a)), 330))


def fold(s):
    s = unicodedata.normalize('NFD', str(s or '').lower())
    s = ''.join(c for c in s if unicodedata.category(c) != 'Mn')
    return re.sub(r'[^a-z0-9]+', ' ', s).strip()


def clean_title(t):
    t = re.sub(r'\(.*?\)|\[.*?\]', ' ', t)
    t = re.split(r'\s+-\s+(?:ao vivo|live|remaster|vers|ac[uú]stic|radio edit)', t, flags=re.I)[0]
    return re.sub(r'\s+', ' ', t).strip()


def artist_parts(a):
    parts = re.split(r'\s+-\s+|-(?=[A-ZÁÉÍÓÚÂÊÔÃÕÇ])|\s+&\s+|\s+(?:feat\.?|ft\.?|part\.?|participa[cç][aã]o)\s+|\s+[Ee]\s+(?=[A-ZÁÉÍÓÚ])|,\s*', a)
    out = [fold(p) for p in parts if fold(p)]
    full = fold(a)
    return [full] + [p for p in out if p != full]


def title_ok(want, got):
    w, g = fold(want), fold(clean_title(got))
    return bool(w) and (w == g or (len(w) > 3 and (g.startswith(w) or w.startswith(g) and len(g) > 3)))


def artist_ok(parts, got):
    g = fold(got)
    if not g:
        return False
    for p in parts:
        if len(p) >= 3 and (p in g or g in p):
            return True
    return False


def year_of(d):
    m = re.match(r'(\d{4})', str(d or ''))
    y = int(m.group(1)) if m else 0
    return y if 1900 <= y <= NOW else 0


def get_json(url, tries=6):
    for k in range(tries):
        try:
            rq = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': 'application/json'})
            with urllib.request.urlopen(rq, timeout=30) as r:
                return json.load(r)
        except Exception as e:
            code = getattr(e, 'code', 0)
            if code == 404:
                return {}
            time.sleep(min(60, 3 * (k + 1) ** 2))
    return None


def parse_ini():
    songs, cur = {}, None
    with open(INI, encoding='utf-8-sig') as f:
        for line in f:
            line = line.strip()
            m = re.match(r'^\[(\d{3,5})\]$', line)
            if m:
                cur = m.group(1).zfill(5); songs[cur] = {'a': '', 't': ''}; continue
            if cur and '=' in line:
                k, v = line.split('=', 1)
                k = k.strip().lower()
                if k == 'artista': songs[cur]['a'] = v.strip()
                elif k == 'musica': songs[cur]['t'] = v.strip()
    return {c: s for c, s in songs.items() if s['a'] and s['t']}


SONGS = parse_ini()
try:
    CACHEDATA = json.load(open(CACHE, encoding='utf-8'))
except Exception:
    CACHEDATA = {}
# consultas feitas pelos computadores do karaokê (o que fica ligado e aprende) — catalogo/anos-mb.json
try:
    for _c, _y in json.load(open(os.path.join(ROOT, 'catalogo', 'anos-mb.json'), encoding='utf-8')).items():
        CACHEDATA.setdefault(_c, {})['mb'] = _y
except Exception:
    pass
LOCK = threading.Lock()


def put(code, key, val):
    with LOCK:
        CACHEDATA.setdefault(code, {})[key] = val


def save():
    with LOCK:
        data = json.dumps(CACHEDATA, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    tmp = CACHE + '.tmp'
    open(tmp, 'w', encoding='utf-8').write(data)
    os.replace(tmp, CACHE)


def mb_worker():
    todo = [c for c in sorted(SONGS) if 'mb' not in CACHEDATA.get(c, {})]
    print(f'MusicBrainz: {len(todo)} músicas para consultar', flush=True)
    last = 0
    for i, code in enumerate(todo):
        if time.time() > LIMIT: break
        s = SONGS[code]; parts = artist_parts(s['a']); t = clean_title(s['t'])
        art = re.sub(r'[^\w\s]', ' ', parts[1] if len(parts) > 1 else parts[0])
        q = f'recording:"{t}" AND artist:({art})'
        wait = 1.15 - (time.time() - last)
        if wait > 0: time.sleep(wait)
        last = time.time()
        r = get_json('https://musicbrainz.org/ws/2/recording?fmt=json&limit=100&query=' + urllib.parse.quote(q))
        if r is None: continue
        ys = []
        for x in r.get('recordings', []):
            if x.get('score', 0) < 70 or not title_ok(t, x.get('title', '')): continue
            names = ' '.join(c.get('name', '') + ' ' + c.get('artist', {}).get('name', '') for c in x.get('artist-credit', []) if isinstance(c, dict))
            if not artist_ok(parts, names): continue
            y = year_of(x.get('first-release-date'))
            if y: ys.append(y)
        put(code, 'mb', min(ys) if ys else 0)
        if i % 200 == 0: save(); print(f'  MusicBrainz {i}/{len(todo)}', flush=True)


def build():
    manual_code, manual_art = {}, {}
    if os.path.exists(MANUAL):
        for line in open(MANUAL, encoding='utf-8'):
            line = line.split('#', 1)[0].strip()
            if '=' not in line: continue
            k, v = [x.strip() for x in line.rsplit('=', 1)]
            if not re.fullmatch(r'\d{4}', v): continue
            if re.fullmatch(r'\d{3,5}', k): manual_code[k.zfill(5)] = int(v)
            else: manual_art[fold(k)] = int(v)
    found = {}
    for c in SONGS:
        d = CACHEDATA.get(c, {})
        ys = [y for y in (d.get('mb'),) if y]
        if ys: found[c] = min(ys)
    by_art, tot_art = {}, {}
    for c, y in found.items(): by_art.setdefault(fold(SONGS[c]['a']), []).append(y)
    for c, s in SONGS.items(): tot_art[fold(s['a'])] = tot_art.get(fold(s['a']), 0) + 1
    out, est = {}, 0
    for c, s in SONGS.items():
        fa = fold(s['a'])
        if c in manual_code: out[c] = manual_code[c]; continue
        if c in found: out[c] = found[c]; continue
        if fa in manual_art: out[c] = manual_art[fa]; continue
        ys = [] if re.search(r'infantil|v[aá]rios|diversos|folcl', fa) else sorted(by_art.get(fa, []))
        if len(ys) >= 5 and len(ys) >= 0.3 * tot_art.get(fa, 1):
            lo, hi = ys[len(ys) // 10], ys[(len(ys) * 9) // 10]
            if hi - lo <= 12: out[c] = int(median(ys)); est += 1
    data = json.dumps(dict(sorted(out.items())), separators=(',', ':'))
    open(OUT, 'w', encoding='utf-8').write(data)
    dec = {}
    for y in out.values(): dec[y // 10 * 10] = dec.get(y // 10 * 10, 0) + 1
    print(f'anos.json: {len(out)} de {len(SONGS)} músicas com ano ({est} estimadas pelo artista)')
    print('  por década:', dict(sorted(dec.items())))


if __name__ == '__main__':
    if '--so-gerar' not in sys.argv:
        mb_worker()
        save()
    build()
    falta = sum(1 for c in SONGS if 'mb' not in CACHEDATA.get(c, {}))
    print(f'Faltam consultar: {falta}')
