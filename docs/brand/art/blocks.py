# The chain as points, in the neuron's own material: the 140 blocks that hold the first story on
# Solana's test network, stacked as a cube (the same lattice as site/zoom.js: 5 x 6 x 5 at pitch 1,
# blocks 0.78 wide, filled bottom to top in chain order), each block a bevelled box whose edges and
# faces are scattered with glowing points like the neuron's surface.
#
#   blender -b -P blocks.py -- <out.bin> [points per block]
#
# File "NRN2" (the neuron's layout): u32 count, then count x 12 bytes: i16 x, y, z (lattice units
# / 3.5, so -1..1), i8 normal x3, u8 block index (0-139), u8 random, u8 part (9 edge, 10 face).
# Points are ordered by block, so a block's points can be found and staggered together.
import bpy, bmesh, math, random, struct, sys, bisect, itertools
from mathutils import Vector

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
OUT = argv[0] if argv else "/tmp/blocks.bin"
PER = int(argv[1]) if len(argv) > 1 else 330
random.seed(5)
bpy.ops.wm.read_factory_settings(use_empty=True)

NX, NY, NZ, PITCH, BS, N = 5, 6, 5, 1.0, 0.78, 140
SCALE = 3.5
EDGE, FACE = 9, 10

def cell(i):
    x, z, y = i % NX, (i // NX) % NZ, i // (NX * NZ)
    return Vector(((x - (NX - 1) / 2) * PITCH, (y - (NY - 1) / 2) * PITCH, (z - (NZ - 1) / 2) * PITCH))

# one bevelled box, sampled once and reused for every block (same look, different place)
bpy.ops.mesh.primitive_cube_add(size=BS)
box = bpy.context.active_object
bev = box.modifiers.new("B", "BEVEL"); bev.width = BS * 0.06; bev.segments = 4
dg = bpy.context.evaluated_depsgraph_get()
bm = bmesh.new(); bm.from_object(box, dg); bmesh.ops.triangulate(bm, faces=bm.faces); bm.normal_update()
tris = [[(l.vert.co.copy(), l.vert.normal.copy()) for l in f.loops] for f in bm.faces]
bm.free()
areas = [((t[1][0] - t[0][0]).cross(t[2][0] - t[0][0])).length / 2 for t in tris]
cum = list(itertools.accumulate(areas)); tot = cum[-1]
half = BS / 2

def sample_face():
    t = tris[bisect.bisect_left(cum, random.random() * tot)]
    u, v = random.random(), random.random()
    if u + v > 1: u, v = 1 - u, 1 - v
    w = 1 - u - v
    return t[0][0] * w + t[1][0] * u + t[2][0] * v, (t[0][1] * w + t[1][1] * u + t[2][1] * v).normalized()

def sample_edge():
    # along one of the 12 edges, just inside the bevel, with a little thickness
    axis = random.randrange(3)
    s1, s2 = random.choice((-1, 1)), random.choice((-1, 1))
    p = [0.0, 0.0, 0.0]
    p[axis] = random.uniform(-half, half)
    others = [a for a in range(3) if a != axis]
    p[others[0]] = s1 * half * 0.985 + random.gauss(0, 0.004)
    p[others[1]] = s2 * half * 0.985 + random.gauss(0, 0.004)
    n = Vector((0.0, 0.0, 0.0)); n[others[0]] = s1; n[others[1]] = s2
    return Vector(p), n.normalized()

pts = []
for i in range(N):
    c = cell(i)
    for k in range(PER):
        edge = k < PER * 0.72          # mostly edges: the boxes read as outlines, like the neuron's rims
        p, n = sample_edge() if edge else sample_face()
        pts.append((c + p, n, i, EDGE if edge else FACE))

clamp = lambda x: max(-1.0, min(1.0, x))
with open(OUT, "wb") as fh:
    fh.write(b"NRN2"); fh.write(struct.pack("<I", len(pts)))
    for p, n, i, part in pts:
        q = p / SCALE
        fh.write(struct.pack("<hhhbbbBBB",
            int(round(clamp(q.x) * 32767)), int(round(clamp(q.y) * 32767)), int(round(clamp(q.z) * 32767)),
            int(round(n.x * 127)), int(round(n.y * 127)), int(round(n.z * 127)),
            i, random.randrange(256), part))
print("exported", len(pts), "points in", N, "blocks ->", OUT)
