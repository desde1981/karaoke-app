#!/usr/bin/env python3
"""Gera o PDF do catálogo do Karaokê a partir de catalogo/musicas.ini.
Agrupado por artista (ordem alfabética), com o código de cada música. Uso:
  python3 tools/catalogo_pdf.py catalogo/musicas.ini docs/Catalogo-Karaoke.pdf
"""
import sys, re, unicodedata, datetime, collections
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
from reportlab.lib.colors import HexColor

src, out = sys.argv[1], sys.argv[2]
txt = open(src, encoding='utf-8-sig').read().replace('\r', '')
songs = []
for m in re.finditer(r'^\[(\d+)\]\nArtista=(.*)\nMusica=(.*)$', txt, re.M):
    code, a, t = m.group(1).zfill(5), m.group(2).strip(), m.group(3).strip()
    if t or a: songs.append((code, a or '(sem artista)', t or '(sem título)'))

def key(s):
    s = unicodedata.normalize('NFD', s.lower())
    s = ''.join(c for c in s if unicodedata.category(c) != 'Mn')
    return re.sub(r'[^a-z0-9]+', ' ', s).strip()
def safe(s):  # Helvetica cobre o Latin-1; o resto vira a letra mais próxima
    out = []
    for c in s:
        try: c.encode('cp1252'); out.append(c)
        except UnicodeEncodeError:
            d = unicodedata.normalize('NFKD', c).encode('ascii', 'ignore').decode()
            out.append(d or '?')
    return ''.join(out)

# junta variações do mesmo artista (maiúsculas/acentos) e usa a grafia mais comum
groups, names = collections.defaultdict(list), collections.defaultdict(collections.Counter)
for code, a, t in songs:
    k = key(a) or '~'; groups[k].append((code, t)); names[k][a] += 1
def letter(k):
    c = k[:1].upper()
    return c if 'A' <= c <= 'Z' else '#'
order = sorted(groups, key=lambda k: (letter(k) != '#', k))  # números primeiro, depois A–Z

W, H = A4; M = 36; TOP = H - 58; BOT = 40; GAP = 18
COLW = (W - 2 * M - GAP) / 2; LEAD = 9.6
PINK, VIOLET, INK, MUTED, LINE = HexColor('#d81b77'), HexColor('#6a3df0'), HexColor('#1b1530'), HexColor('#6b6680'), HexColor('#e6e2f0')

# monta as linhas: cabeçalho do artista + músicas (código e título), quebrando títulos longos
from reportlab.pdfbase.pdfmetrics import stringWidth
def fit(s, font, size, w):
    if stringWidth(s, font, size) <= w: return s
    while s and stringWidth(s + '…', font, size) > w: s = s[:-1]
    return s + '…'
lines = []  # (tipo, texto, código, letra)
for k in order:
    art = safe(names[k].most_common(1)[0][0])
    L = letter(k)
    lines.append(('A', art, '', L))
    for code, t in sorted(groups[k], key=lambda x: (key(x[1]), x[0])):
        lines.append(('S', safe(t), code, L))

# distribui em páginas de 2 colunas; o artista não fica sozinho no fim da coluna
pages, col, y, cur = [], 0, TOP, []
def newcol():
    global col, y, cur
    col += 1; y = TOP
    if col > 1: pages.append(cur); cur = []; col = 0
curArt = None
for i, ln in enumerate(lines):
    if ln[0] == 'A': curArt = ln
    need = LEAD + (4 if ln[0] == 'A' else 0)
    if ln[0] == 'A' and y - need - LEAD < BOT: newcol()
    elif y - need < BOT:
        newcol()
        if ln[0] == 'S' and curArt:  # artista continua na coluna nova
            y -= 4; cur.append((col, y, ('A', curArt[1] + ' (continuação)', '', curArt[3]))); y -= LEAD
    if ln[0] == 'A': y -= 4
    cur.append((col, y, ln)); y -= LEAD
pages.append(cur)

first_page = {}
for pi, pg in enumerate(pages):
    for _, _, ln in pg:
        if ln[3] not in first_page: first_page[ln[3]] = pi + 2  # página 1 é a capa

c = canvas.Canvas(out, pagesize=A4)
c.setTitle('Catálogo do Karaokê'); c.setAuthor('Karaokê'); c.setSubject('Lista de músicas por artista')
today = datetime.date.today().strftime('%d/%m/%Y')
total = len(songs); n_art = len(groups)

# capa
c.setFillColor(HexColor('#140f2b')); c.rect(0, 0, W, H, fill=1, stroke=0)
c.setFillColor(PINK); c.rect(0, H - 12, W, 12, fill=1, stroke=0)
c.setFillColor(HexColor('#ffffff')); c.setFont('Helvetica-Bold', 40); c.drawString(M + 10, H - 170, 'Catálogo do Karaokê')
c.setFont('Helvetica', 15); c.setFillColor(HexColor('#c9c3e6'))
c.drawString(M + 12, H - 200, f'{total:,} músicas de {n_art:,} artistas'.replace(',', '.'))
c.drawString(M + 12, H - 220, f'Atualizado em {today}')
c.setFont('Helvetica', 11.5); y0 = H - 280
for s in ['Como usar: ache o artista (ordem alfabética), veja o código da música',
          'e digite o código na TV ou no celular. Também dá para buscar pelo nome',
          'direto na tela do karaokê.']:
    c.drawString(M + 12, y0, s); y0 -= 17
c.setFont('Helvetica-Bold', 13); c.setFillColor(HexColor('#ffffff')); c.drawString(M + 12, y0 - 30, 'Índice')
c.setFont('Helvetica', 12); xs = [M + 12 + i * 98 for i in range(5)]; yy = y0 - 56; i = 0
for L in ['#'] + [chr(x) for x in range(65, 91)]:
    if L not in first_page: continue
    x = xs[i % 5]; y = yy - (i // 5) * 22
    c.setFillColor(PINK); c.setFont('Helvetica-Bold', 13); c.drawString(x, y, '0-9' if L == '#' else L)
    c.setFillColor(HexColor('#c9c3e6')); c.setFont('Helvetica', 12); c.drawString(x + 30, y, f'pág. {first_page[L]}')
    c.linkRect('', f'L{L}', (x - 2, y - 4, x + 90, y + 14), relative=0); i += 1
c.showPage()

# páginas
for pi, pg in enumerate(pages):
    num = pi + 2
    letters = sorted({ln[3] for _, _, ln in pg}, key=lambda L: (L != '#', L))
    for L in letters:
        if first_page.get(L) == num: c.bookmarkPage(f'L{L}'); c.addOutlineEntry('0-9' if L == '#' else L, f'L{L}', 0)
    c.setFillColor(VIOLET); c.rect(0, H - 6, W, 6, fill=1, stroke=0)
    c.setFillColor(INK); c.setFont('Helvetica-Bold', 11); c.drawString(M, H - 32, 'Catálogo do Karaokê')
    c.setFont('Helvetica-Bold', 16); c.setFillColor(PINK)
    c.drawRightString(W - M, H - 34, ' · '.join('0-9' if L == '#' else L for L in letters))
    c.setStrokeColor(LINE); c.setLineWidth(.6); c.line(M, H - 42, W - M, H - 42)
    c.line(M + COLW + GAP / 2, TOP + 6, M + COLW + GAP / 2, BOT - 4)
    for col, y, ln in pg:
        x = M + col * (COLW + GAP)
        if ln[0] == 'A':
            c.setFillColor(VIOLET); c.setFont('Helvetica-Bold', 8.6); c.drawString(x, y, fit(ln[1], 'Helvetica-Bold', 8.6, COLW))
        else:
            c.setFillColor(PINK); c.setFont('Helvetica-Bold', 8); c.drawString(x + 4, y, ln[2])
            c.setFillColor(INK); c.setFont('Helvetica', 8); c.drawString(x + 34, y, fit(ln[1], 'Helvetica', 8, COLW - 34))
    c.setFillColor(MUTED); c.setFont('Helvetica', 7.5)
    c.drawString(M, 22, f'{total:,} músicas · atualizado em {today}'.replace(',', '.'))
    c.drawRightString(W - M, 22, f'{num} / {len(pages) + 1}')
    c.showPage()
c.save()
print(f'{out}: {total} músicas, {n_art} artistas, {len(pages) + 1} páginas')
