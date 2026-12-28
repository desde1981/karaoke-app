#!/usr/bin/env python3
"""Gera catalogo/ritmos.json (artista -> ritmo) a partir de catalogo/musicas.ini e tools/generos.txt.
Artistas que não estão na lista: usa o 1º artista de um dueto ("X - Y"), o código e o idioma dos títulos."""
import re, json, unicodedata, collections, sys
ini, lista, out = sys.argv[1], sys.argv[2], sys.argv[3]
def key(s):
    s = unicodedata.normalize('NFD', s.lower()); s = ''.join(c for c in s if unicodedata.category(c) != 'Mn')
    return re.sub(r'[^a-z0-9]+', ' ', s).strip()
def solta(k):  # "Beatles, The" = "The Beatles" = "Beatles"; "Kool & The Gang" = "Kool E The Gang"
    k = re.sub(r'\b([a-z0-9]) (?=[a-z0-9]\b)', r'\1', k)
    k = re.sub(r' the$', '', re.sub(r'^(the|os|as|o|a) (?=.)', '', k))
    return re.sub(r'(?<=.) (e|and|y)(?= )', '', k).replace(' ', '')
ORDER = []
manual = {}
for line in open(lista, encoding='utf-8'):
    line = line.strip()
    if not line or line.startswith('#') or ':' not in line: continue
    g, names = line.split(':', 1); g = g.strip(); ORDER.append(g)
    for n in names.split(';'):
        k = key(n)
        if k: manual.setdefault(k, [])
        if k and g not in manual[k]: manual[k].append(g)  # o mesmo artista pode estar em mais de um ritmo
SOLTAS = {}
for k, v in manual.items(): SOLTAS.setdefault(solta(k), v)
def lista_de(k): return manual.get(k) or SOLTAS.get(solta(k)) or []
EN = set('the you me my love i it is your of in on to and be all what don t can s baby girl heart night time way never one like we no so do let just are this that when go for with oh yeah know want need'.split())
ES = set('el la de que mi te tu amor no y en por un una yo me corazon como mas lo se es'.split())
IT = set('il che di non per sei ti mi una sono vita cuore amore della nel io gli sempre ancora tutto questa questo ciao bella notte'.split())
FR = set('je le les et pas mon ma pour qui avec toi moi est une des dans mais tout vous ne plus ce sur suis elle'.split())
JA = set('no wa ga ni wo koi yume kokoro sakura namida anata watashi boku kimi hana sora uta yoru haru aki fuyu natsu kaze umi machi sake onna otoko ame tsuki hoshi kita minato zake jinsei bushi ondo shigure gawa yama koro kara made yo ne sayonara arigato'.split())
PT = set('o a de que eu meu minha voce amor nao e em um uma pra por mais te seu sua coracao vida quando tudo amo'.split())
txt = open(ini, encoding='utf-8-sig').read().replace('\r', '')
info = collections.defaultdict(lambda: {'n': 0, 'hi': 0, 'en': 0, 'es': 0, 'pt': 0, 'it': 0, 'fr': 0, 'ja': 0})
for c, a, t in re.findall(r'^\[(\d+)\]\nArtista=(.*)\nMusica=(.*)$', txt, re.M):
    d = info[key(a)]; d['n'] += 1; d['hi'] += int(c) >= 50000
    w = set(key(t).split()); d['en'] += len(w & EN); d['es'] += len(w & ES); d['pt'] += len(w & PT); d['it'] += len(w & IT); d['fr'] += len(w & FR); d['ja'] += len(w & JA)
def guess(k, d):
    if lista_de(k): return lista_de(k)[0]
    if 'infantil' in k or 'crianca' in k or k.startswith('children s'): return 'Infantil'
    if 'gospel' in k or 'padre ' in k or k.startswith('pr ') or 'louvor' in k: return 'Gospel'
    for sep in [' part ', ' feat ', ' ft ', ' com ', ' x ']:
        if sep in f' {k} ':
            first = f' {k} '.split(sep)[0].strip()
            if first in manual: return manual[first][0]
    m = re.split(r' (?:part|feat|ft) ', k)
    if m[0] in manual: return manual[m[0]][0]
    top = max(('ja', 'it', 'fr', 'en', 'es', 'pt'), key=lambda x: d[x])
    if d[top] >= 1:
        if top == 'ja' and d['ja'] >= 2: return 'Japonesas'
        if top == 'it' and d['it'] > d['es'] + d['pt']: return 'Italianas'
        if top == 'fr' and d['fr'] > d['en']: return 'Francesas'
    if d['en'] > max(d['es'], d['pt']) and d['en'] >= 1: return 'Internacional (vários)'
    if d['es'] > d['pt'] and d['es'] >= 1: return 'Latinas'
    return 'Outros'
# duetos "Artista A - Artista B": o nome original tem " - "
names = {}
for a in re.findall(r'^Artista=(.*)$', txt, re.M): names.setdefault(key(a), a)
INFANTIL = re.compile(r'^infantil|^children s|^disney|disney (frozen|moana|rei leao|aladdin|enrolados|tarzan|a bela|cinderela)|balao magico|^turma do balao|^a turma do balao|^castelo ra tim bum|^a turma da monica|^cocorico|^frozen$|^a pequena sereia|^mundo bita|^galinha pintadinha|^palavra cantada|^patati|^a molecada|^ping fong|^parabens a voce|criancas$|criancas |^mara maravilha|^trem da alegria|^chiquititas|^xuxa|^angelica$|^eliana$|^eliana e |high school musical|^bob esponja|^peppa|^barney|^teletubbies|^sitio do picapau|^carrossel|^patrulha canina|^bita$')
res = {}
for k, d in info.items():
    g = list(lista_de(k))
    if not g and ' - ' in names.get(k, ''):  # dueto "A - B": junta os ritmos dos dois
        for part in names[k].split(' - '):
            for x in lista_de(key(part)):
                if x not in g: g.append(x)
    if not g: g = [guess(k, d)]
    if INFANTIL.search(k) and not k.startswith('mr children') and 'Infantil' not in g:
        g = ['Infantil'] + [x for x in g if x not in ('Outros', 'Internacional (vários)')]
    res[k] = g[0] if len(g) == 1 else g
cnt = collections.Counter(x for v in res.values() for x in (v if isinstance(v, list) else [v]))
ORDER = [g for g in dict.fromkeys(ORDER + ['Internacional (vários)', 'Latinas', 'Outros'])]
json.dump({'ordem': ORDER, 'artistas': dict(sorted(res.items()))}, open(out, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
songs = collections.Counter(); 
for k, d in info.items():
    for x in (res[k] if isinstance(res[k], list) else [res[k]]): songs[x] += d['n']
for g in ORDER: print(f'{g}: {cnt[g]} artistas, {songs[g]} músicas')
