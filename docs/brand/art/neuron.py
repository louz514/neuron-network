# Neuron Network hero, third generation: an anatomically credible multipolar neuron in the
# mark's layout (dendrites radiating around the cell body, the axon curving to the lower right),
# exported as points for the live viewer (site/neuron.js).
#
#   blender -b -P neuron3.py -- <out.bin> [count]
#
# Anatomy: a star-shaped soma that flows into seven dendrite trunks; dendrites that taper fast
# near the soma and slowly after, branching three or four times into fine tips, studded with
# spines; an axon hillock, a thin initial segment, myelin sheaths separated by nodes of Ranvier,
# and a terminal arbor ending in boutons; a nucleus and nucleolus inside the soma.
#
# File "NRN2": u32 count, then count × 12 bytes: i16 x, y, z (-1..1, y up, z toward the viewer),
# i8 nx, ny, nz (unit normal ×127), i8 signal (-127 dendrite tips … 0 soma … 127 axon end),
# u8 random, u8 part (0 soma, 1 dendrite, 2 axon, 3 myelin, 4 nucleus, 5 spine, 6 bouton).
import bpy, bmesh, math, random, struct, sys, bisect, itertools
from collections import deque
from mathutils import Vector, Quaternion, Matrix
from mathutils.kdtree import KDTree

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
OUT = argv[0] if argv else "/tmp/neuron.bin"
COUNT = int(argv[1]) if len(argv) > 1 else 76000
random.seed(23)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
SOMA, DEND, AXON, MYELIN, NUC, SPINE, BOUTON = range(7)

# ---------- skeleton (one tree for dendrites, one for the axon), with radii and signal
verts, radii, part_of, edges = [], [], [], []
def add(p, r, part):
    verts.append(p.copy()); radii.append(r); part_of.append(part); return len(verts) - 1

def smooth_walk(d, k, amt=0.06):
    # a gently curving direction: low-frequency wander
    return (d + Vector((random.gauss(0, amt), random.gauss(0, amt * 0.7), random.gauss(0, amt)))).normalized()

def branch_dirs(d, n, spread):
    out = []
    base = d.orthogonal().normalized()
    phase = random.uniform(0, 2 * math.pi)
    for i in range(n):
        ax = base.copy(); ax.rotate(Quaternion(d, phase + i * 2 * math.pi / n + random.uniform(-0.4, 0.4)))
        nd = d.copy(); nd.rotate(Quaternion(ax, spread * random.uniform(0.75, 1.2))); out.append(nd)
    return out

def dendrite(parent, pos, d, length, r_start, r_end, depth):
    n = max(6, int(length / 0.035)); cur, p = parent, pos.copy()
    for i in range(1, n + 1):
        t = i / n
        d = smooth_walk(d, i, 0.05 if depth > 1 else 0.08)
        p = p + d * (length / n)
        r = r_end + (r_start - r_end) * (1 - t) ** 1.6
        c = add(p, r, DEND); edges.append((cur, c)); cur = c
    if depth > 0:
        kids = 2 if random.random() < 0.8 else 3
        for nd in branch_dirs(d, kids, random.uniform(0.38, 0.62)):
            # Rall-like: the children together carry the parent's end, each a little thinner
            dendrite(cur, p, nd, length * random.uniform(0.62, 0.8), r_end * 0.86, max(0.006, r_end * 0.5), depth - 1)

root = add(Vector((0, 0, 0)), 0.0, SOMA)
trunks = []
for ang in (100, 140, 178, 216, 254, 292, 52):
    a = math.radians(ang + random.uniform(-7, 7))
    d = Vector((math.cos(a), random.uniform(-0.6, 0.6), math.sin(a))).normalized()
    trunks.append(d)
    start = d * 0.26
    s = add(start, 0.12, DEND); edges.append((root, s))
    dendrite(s, start, d, random.uniform(0.55, 0.75), 0.12, 0.05, random.choice((3, 3, 4)))

# the axon: a smooth path out to the right and down (cubic Bezier in 3D)
P0 = Vector((0.24, -0.05, -0.08)); P1 = Vector((1.25, 0.25, 0.05)); P2 = Vector((2.05, -0.15, -0.55)); P3 = Vector((1.75, 0.1, -1.55))
def bez(t):
    u = 1 - t
    return P0 * u ** 3 + P1 * 3 * u * u * t + P2 * 3 * u * t * t + P3 * t ** 3
AX_N = 260
ax_pts = [bez(i / AX_N) for i in range(AX_N + 1)]
ax_len = sum((ax_pts[i + 1] - ax_pts[i]).length for i in range(AX_N))
prev = add(ax_pts[0], 0.07, AXON); edges.append((root, prev)); axon_start = prev
myelin_spans = []  # (start index, end index) along ax_pts
SEG, NODE = 0.30, 0.045
acc, i0, in_myelin = 0.0, None, False
for i in range(1, AX_N + 1):
    step = (ax_pts[i] - ax_pts[i - 1]).length; acc += step
    t = i / AX_N
    r = 0.07 * (1 - t / 0.06) + 0.028 * (t / 0.06) if t < 0.06 else 0.028   # hillock tapering into the axon
    c = add(ax_pts[i], r, AXON); edges.append((prev, c)); prev = c
    # myelin from 10% to 90% of the length, SEG long with NODE gaps
    dist = acc / ax_len
    if 0.1 < dist < 0.9:
        phase = ((acc - 0.1 * ax_len) % (SEG + NODE))
        if phase < SEG and not in_myelin: in_myelin, i0 = True, i
        elif phase >= SEG and in_myelin: in_myelin = False; myelin_spans.append((i0, i))
if in_myelin: myelin_spans.append((i0, AX_N))
end_p, end_d = ax_pts[-1], (ax_pts[-1] - ax_pts[-2]).normalized()
bouton_at = []
def terminal(parent, pos, d, length, r, depth):
    n = max(4, int(length / 0.035)); cur, p = parent, pos.copy()
    for i in range(1, n + 1):
        d = smooth_walk(d, i, 0.09); p = p + d * (length / n)
        c = add(p, r * (1 - 0.4 * i / n), AXON); edges.append((cur, c)); cur = c
    if depth > 0:
        for nd in branch_dirs(d, 2, 0.6): terminal(cur, p, nd, length * 0.7, r * 0.8, depth - 1)
    else:
        bouton_at.append(p.copy())
for nd in branch_dirs(end_d, 4, 0.55): terminal(prev, end_p, nd, 0.32, 0.018, 2)
axon_set = set(range(axon_start, len(verts)))

# signal coordinate along the tree
adj = {i: [] for i in range(len(verts))}
for a_, b_ in edges: adj[a_].append(b_); adj[b_].append(a_)
dist = {root: 0.0}; q = deque([root])
while q:
    u = q.popleft()
    for v in adj[u]:
        if v not in dist: dist[v] = dist[u] + (verts[v] - verts[u]).length; q.append(v)
dmax = max(dist[i] for i in range(len(verts)) if i not in axon_set and i != root)
amax = max(dist[i] for i in axon_set)
sig = [0.0 if i == root else (dist[i] / amax if i in axon_set else -dist[i] / dmax) for i in range(len(verts))]

# ---------- surfaces
def skin_obj(name, idx_set, root_idx):
    # a mesh of just these skeleton vertices and the edges among them
    keep = sorted(idx_set); remap = {o: n for n, o in enumerate(keep)}
    es = [(remap[a_], remap[b_]) for a_, b_ in edges if a_ in remap and b_ in remap]
    me = bpy.data.meshes.new(name); me.from_pydata([tuple(verts[i]) for i in keep], es, [])
    ob = bpy.data.objects.new(name, me); scene.collection.objects.link(ob)
    sk = ob.modifiers.new("Skin", "SKIN"); sk.use_smooth_shade = True
    sv = me.skin_vertices[0].data
    for o, n in remap.items():
        r = max(radii[o], 0.006); sv[n].radius = (r, r); sv[n].use_root = (o == root_idx)
    sub = ob.modifiers.new("Sub", "SUBSURF"); sub.levels = 1; sub.render_levels = 1
    return ob, keep

dend_idx = set(i for i in range(len(verts)) if i not in axon_set and i != root)
dend_root = min(dend_idx)  # any vertex works as the skin root of a tree
# the dendrite forest is one tree per trunk; link each trunk to a hidden hub so skin has a root
dend_obj, _ = skin_obj("dendrites", dend_idx | {root}, root)
radii[root] = 0.18  # the hub sits inside the soma
sv = dend_obj.data.skin_vertices[0].data; sv[0].radius = (0.18, 0.18)
axon_obj, _ = skin_obj("axon", axon_set | {root}, root)

# star-shaped soma: a sphere pushed out toward each trunk and toward the axon hillock
bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=6, radius=1, location=(0, 0, 0))
soma = bpy.context.active_object
pulls = [(d, 0.2) for d in trunks] + [((P1 - P0).normalized(), 0.16)]
for v in soma.data.vertices:
    u = v.co.normalized(); r = 0.23
    for d, amt in pulls: r += amt * max(0.0, u.dot(d)) ** 6
    r *= 1 + 0.03 * math.sin(u.x * 9) * math.cos(u.z * 7)
    v.co = u * r
soma.data.update()

def capsule(a, b, r):
    d = b - a
    bpy.ops.mesh.primitive_uv_sphere_add(radius=1, location=(a + b) / 2, segments=32, ring_count=16)
    c = bpy.context.active_object
    c.scale = (d.length / 2 + r * 0.3, r, r)
    c.rotation_mode = "QUATERNION"; c.rotation_quaternion = Vector((1, 0, 0)).rotation_difference(d.normalized())
    return c
myelin = [capsule(ax_pts[s0], ax_pts[s1], 0.062) for s0, s1 in myelin_spans]
boutons = []
for p in bouton_at:
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.034, location=p, segments=24, ring_count=12); boutons.append(bpy.context.active_object)

# ---------- sample points
dg = bpy.context.evaluated_depsgraph_get()
kd = KDTree(len(verts))
for i, v in enumerate(verts): kd.insert(v, i)
kd.balance()
def tri_list(obj):
    bm = bmesh.new(); bm.from_object(obj, dg); bm.transform(obj.matrix_world)
    bmesh.ops.triangulate(bm, faces=bm.faces); bm.normal_update()
    tris = [[(l.vert.co.copy(), l.vert.normal.copy()) for l in f.loops] for f in bm.faces]
    bm.free(); return tris
def sample(objs, n, part, sig_fn):
    tris = [t for o in objs for t in tri_list(o)]
    if not tris or n <= 0: return []
    areas = [((t[1][0] - t[0][0]).cross(t[2][0] - t[0][0])).length / 2 for t in tris]
    cum = list(itertools.accumulate(areas)); tot = cum[-1]; out = []
    for _ in range(n):
        t = tris[bisect.bisect_left(cum, random.random() * tot)]
        u, v = random.random(), random.random()
        if u + v > 1: u, v = 1 - u, 1 - v
        w = 1 - u - v
        p = t[0][0] * w + t[1][0] * u + t[2][0] * v
        nm = (t[0][1] * w + t[1][1] * u + t[2][1] * v).normalized()
        out.append((p, nm, sig_fn(p), part))
    return out
def nearest_sig(p):
    _, i, _ = kd.find(p); return sig[i]

N = COUNT
pts = []
pts += sample([soma], int(N * 0.12), SOMA, lambda p: 0.0)
pts += sample([dend_obj], int(N * 0.52), DEND, nearest_sig)
pts += sample([axon_obj], int(N * 0.08), AXON, nearest_sig)
pts += sample(myelin, int(N * 0.12), MYELIN, nearest_sig)
pts += sample(boutons, int(N * 0.025), BOUTON, lambda p: 1.0)
# spines: tiny stalks with a head, on the finer dendrites
dend_surface = sample([dend_obj], int(N * 0.02), DEND, nearest_sig)
for p, nm, sg, _ in dend_surface:
    if sg > -0.35: continue  # not on the thick trunks near the soma
    L = random.uniform(0.018, 0.04)
    for k in range(4):
        pts.append((p + nm * (L * (0.3 + 0.7 * k / 3)) + Vector((random.gauss(0, 0.003),) * 3), nm, sg, SPINE))
# nucleus (a filled ellipsoid) and nucleolus
nc = Vector((0.02, 0.06, 0.03))
for i in range(int(N * 0.05)):
    while True:
        v = Vector((random.uniform(-1, 1), random.uniform(-1, 1), random.uniform(-1, 1)))
        if v.length <= 1: break
    small = random.random() < 0.18
    p = nc + (Vector((0.035, 0.035, 0.035)) * 1 if small else Vector((0.12, 0.11, 0.13))) * 0 + Vector((v.x * (0.035 if small else 0.12), v.y * (0.035 if small else 0.11), v.z * (0.035 if small else 0.13)))
    pts.append((p, v.normalized() if v.length > 1e-6 else Vector((0, 0, 1)), 0.0, NUC))

# ---------- orient, normalise, write
rot = Matrix.Rotation(math.radians(14), 3, "X") @ Matrix.Rotation(math.radians(-12), 3, "Y") @ Matrix.Rotation(math.radians(-6), 3, "Z")
P = [(rot @ p, (rot @ n).normalized(), s, k) for p, n, s, k in pts]
lo = Vector((min(p.x for p, *_ in P), min(p.y for p, *_ in P), min(p.z for p, *_ in P)))
hi = Vector((max(p.x for p, *_ in P), max(p.y for p, *_ in P), max(p.z for p, *_ in P)))
# spin about the cell body: centre on the soma, scale by the farthest point from it
mid = Vector((0, 0, 0)); half = max(p.length for p, *_ in P)
random.shuffle(P)  # any prefix is an even sample (phones draw fewer)
clamp = lambda x, a, b: max(a, min(b, x))
with open(OUT, "wb") as fh:
    fh.write(b"NRN2"); fh.write(struct.pack("<I", len(P)))
    for p, n, s, k in P:
        q_ = (p - mid) / half
        # Blender: x right, y depth (away from the camera), z up -> file: x right, y up, z toward viewer
        fh.write(struct.pack("<hhhbbbbBB",
            int(round(clamp(q_.x, -1, 1) * 32767)), int(round(clamp(q_.z, -1, 1) * 32767)), int(round(clamp(-q_.y, -1, 1) * 32767)),
            int(round(n.x * 127)), int(round(n.z * 127)), int(round(-n.y * 127)),
            int(round(clamp(s, -1, 1) * 127)), random.randrange(256), k))
print("exported", len(P), "points;", "myelin segments", len(myelin_spans), "boutons", len(bouton_at), "->", OUT)
