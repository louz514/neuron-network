# Neuron Network hero, second generation: an organic neuron grown as a branching tree (fine,
# tapering dendrites, a long axon with myelin beads curving to the lower right, like the mark),
# rendered in one of four styles.
#   blender -b -P neuron2.py -- <out.png> <organic|glass|points|lines> [res] [samples]
import bpy, math, random, sys
from mathutils import Vector, Quaternion

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
OUT = argv[0] if argv else "/tmp/n2.png"
STYLE = argv[1] if len(argv) > 1 else "organic"
RES = int(argv[2]) if len(argv) > 2 else 900
SAMPLES = int(argv[3]) if len(argv) > 3 else 64
ANGLE = float(argv[4]) if len(argv) > 4 else 0.0
SOLID = STYLE.startswith("organic") or STYLE == "glass"
MINR = 0.013 if SOLID else 0.006

random.seed(11)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

def srgb(h):
    h = h.lstrip("#"); c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple((x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4) for x in c) + (1,)
PINK, PURPLE, BONE = srgb("#e88ccb"), srgb("#9945ff"), srgb("#faf7f2")

# ---------- the tree
verts, edges, radii = [], [], []
axon_set = set()
def add(p, r):
    verts.append(p.copy()); radii.append(r); return len(verts) - 1

def jitter(d, amt):
    return (d + Vector((random.gauss(0, amt), random.gauss(0, amt * 0.6), random.gauss(0, amt)))).normalized()

def turn(d, ang):
    ax = d.orthogonal().normalized()
    ax.rotate(Quaternion(d, random.uniform(0, 2 * math.pi)))
    nd = d.copy(); nd.rotate(Quaternion(ax, ang)); return nd

def grow(parent, pos, d, length, r0, depth):
    n = max(5, int(length / 0.05))
    cur, p = parent, pos.copy()
    for i in range(1, n + 1):
        d = jitter(d, 0.10)
        p += d * (length / n)
        r = r0 * (1 - 0.45 * i / n)
        cur_new = add(p, max(r, MINR)); edges.append((cur, cur_new)); cur = cur_new
    if depth > 0:
        for _ in range(2 if depth > 1 else random.choice((2, 3))):
            grow(cur, p, turn(d, random.uniform(0.35, 0.75)), length * random.uniform(0.5, 0.72), r0 * 0.55, depth - 1)
    else:
        # fine terminal twigs
        for _ in range(random.choice((1, 2))):
            grow_twig(cur, p, turn(d, random.uniform(0.3, 0.8)), length * 0.45, max(r0 * 0.55, MINR))

def grow_twig(parent, pos, d, length, r0):
    n = max(3, int(length / 0.05)); cur, p = parent, pos.copy()
    for i in range(1, n + 1):
        d = jitter(d, 0.14); p += d * (length / n)
        c2 = add(p, max(r0 * (1 - 0.7 * i / n), MINR)); edges.append((cur, c2)); cur = c2

root = add(Vector((0, 0, 0)), 0.42)
# primary dendrites, radiating in the mark's directions (degrees in the picture plane)
for ang in (102, 142, 176, 214, 252, 292, 56):
    a = math.radians(ang + random.uniform(-8, 8))
    d = Vector((math.cos(a), random.uniform(-0.75, 0.75), math.sin(a))).normalized()
    start = d * 0.3
    s = add(start, 0.2); edges.append((root, s))
    grow(s, start, d, random.uniform(0.75, 1.05), 0.19, 2)

# the axon: out to the right, then curving down, with myelin beads (the mark's dashes)
a_pts = []
p = Vector((0.32, 0, -0.04)); d = Vector((1, 0, -0.12)).normalized()
prev = add(p, 0.12); edges.append((root, prev)); axon_start = prev
N = 90
for i in range(1, N + 1):
    t = i / N
    bend = math.radians(1.55) if t > 0.25 else math.radians(0.2)
    d.rotate(Quaternion(Vector((0, 1, 0)), bend))  # curve downward
    p = p + d * 0.036
    bead = 0.5 + 0.5 * math.cos((t * 7.0) * 2 * math.pi)  # 7 myelin segments
    r = 0.045 + (0.04 * (bead ** 3) if 0.12 < t < 0.92 else 0)
    cur = add(p, r); edges.append((prev, cur)); prev = cur
end_pos, end_dir = p.copy(), d.copy()
for k in range(4):  # terminal arbor
    grow(prev, end_pos, turn(end_dir, random.uniform(0.3, 0.9)), random.uniform(0.35, 0.55), 0.04, 1)
axon_set = set(range(axon_start, len(verts)))

me = bpy.data.meshes.new("tree"); me.from_pydata([tuple(v) for v in verts], edges, [])
tree = bpy.data.objects.new("tree", me); scene.collection.objects.link(tree)
tree.rotation_euler = (math.radians(14), math.radians(-12), math.radians(-6 + ANGLE))

def skin_mesh(obj, levels=2):
    sk = obj.modifiers.new("Skin", "SKIN"); sk.use_smooth_shade = True
    sv = obj.data.skin_vertices[0].data
    for i, r in enumerate(radii):
        sv[i].radius = (r, r); sv[i].use_root = (i == root)
    sub = obj.modifiers.new("Sub", "SUBSURF"); sub.levels = levels; sub.render_levels = levels

def soma(r=0.46):
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=5, radius=r, location=(0, 0, 0))
    s = bpy.context.active_object
    dsp = s.modifiers.new("D", "DISPLACE"); tex = bpy.data.textures.new("n", "CLOUDS"); tex.noise_scale = 0.35
    dsp.texture = tex; dsp.strength = 0.08
    s.rotation_euler = tree.rotation_euler; bpy.ops.object.shade_smooth()
    return s

def principled(name):
    m = bpy.data.materials.new(name); m.use_nodes = True
    return m, m.node_tree, m.node_tree.nodes["Principled BSDF"]

def emission(name, color, strength):
    m = bpy.data.materials.new(name); m.use_nodes = True; nt = m.node_tree
    for n in list(nt.nodes): nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial"); em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = color; em.inputs["Strength"].default_value = strength
    nt.links.new(em.outputs[0], out.inputs[0]); return m, nt, em

# ---------- export for the web viewer: points on the surface, with a signal coordinate
if STYLE == "export":
    import struct, bmesh
    from collections import deque
    from mathutils.kdtree import KDTree
    COUNT = int(argv[2]) if len(argv) > 2 else 70000
    # distance along the tree from the soma, signed: dendrites negative, axon positive
    adj = {i: [] for i in range(len(verts))}
    for a_, b_ in edges: adj[a_].append(b_); adj[b_].append(a_)
    dist = {root: 0.0}; q = deque([root])
    while q:
        u = q.popleft()
        for v in adj[u]:
            if v not in dist:
                dist[v] = dist[u] + (verts[v] - verts[u]).length; q.append(v)
    dmax = max(dist[i] for i in range(len(verts)) if i not in axon_set) or 1
    amax = max(dist[i] for i in axon_set) or 1
    sig = [ (dist[i] / amax) if i in axon_set else -(dist[i] / dmax) for i in range(len(verts)) ]
    rot = tree.rotation_euler.to_matrix()
    kd = KDTree(len(verts))
    for i, v in enumerate(verts): kd.insert(v, i)
    kd.balance()
    # the surface: skinned tree + soma, in tree space
    skin_mesh(tree, 1); s_ = soma(0.4); s_.rotation_euler = (0, 0, 0)
    dg = bpy.context.evaluated_depsgraph_get()
    tris = []
    for o in (tree, s_):
        bm = bmesh.new(); bm.from_object(o, dg); bmesh.ops.triangulate(bm, faces=bm.faces)
        for f in bm.faces: tris.append([o.matrix_world.to_3x3() @ l.vert.co if o is s_ else l.vert.co.copy() for l in f.loops])
        bm.free()
    import itertools
    areas = [((t[1] - t[0]).cross(t[2] - t[0])).length / 2 for t in tris]
    cum = list(itertools.accumulate(areas)); total = cum[-1]
    import bisect
    pts = []
    for _ in range(COUNT):
        t = tris[bisect.bisect_left(cum, random.random() * total)]
        u, v = random.random(), random.random()
        if u + v > 1: u, v = 1 - u, 1 - v
        p = t[0] + (t[1] - t[0]) * u + (t[2] - t[0]) * v
        _, idx, _ = kd.find(p)
        pts.append((rot @ p, sig[idx] if idx != root else 0.0))
    lo = Vector((min(p.x for p, _ in pts), min(p.y for p, _ in pts), min(p.z for p, _ in pts)))
    hi = Vector((max(p.x for p, _ in pts), max(p.y for p, _ in pts), max(p.z for p, _ in pts)))
    mid = (lo + hi) / 2; half = max(hi - lo) / 2
    random.shuffle(pts)  # so any prefix is an even sample (phones draw fewer)
    with open(OUT, "wb") as fh:
        fh.write(b"NRN1"); fh.write(struct.pack("<I", len(pts)))
        for p, sg in pts:
            q_ = (p - mid) / half  # -1..1, centred
            fh.write(struct.pack("<hhh", *(int(round(c * 32767)) for c in (q_.x, q_.z, -q_.y))))  # y up, z toward viewer
        for p, sg in pts:
            fh.write(struct.pack("<bB", int(round(sg * 127)), random.randrange(256)))
    print("exported", len(pts), "points to", OUT)
    sys.exit(0)

# ---------- styles
glare = 0.0
if SOLID:
    skin_mesh(tree, 2)
    s = soma()
    bpy.ops.object.select_all(action="DESELECT")
    for o in (tree, s):
        bpy.context.view_layer.objects.active = o
        for md in list(o.modifiers): bpy.ops.object.modifier_apply(modifier=md.name)
    tree.select_set(True); s.select_set(True); bpy.context.view_layer.objects.active = tree; bpy.ops.object.join()
    rm = tree.modifiers.new("R", "REMESH"); rm.mode = "VOXEL"; rm.voxel_size = 0.0065
    sm = tree.modifiers.new("S", "SMOOTH"); sm.factor = 0.6; sm.iterations = 6
    for md in list(tree.modifiers): bpy.ops.object.modifier_apply(modifier=md.name)
    bpy.ops.object.shade_smooth()
    s = tree
    if STYLE.startswith("organic"):
        m, nt, b = principled("membrane")
        b.inputs["Base Color"].default_value = PINK
        b.inputs["Subsurface Weight"].default_value = 1.0
        b.inputs["Subsurface Radius"].default_value = (1.0, 0.55, 0.8)
        b.inputs["Subsurface Scale"].default_value = 0.12
        b.inputs["Roughness"].default_value = 0.42
        b.inputs["Coat Weight"].default_value = 0.25
        b.inputs["Coat Roughness"].default_value = 0.2
        tree.data.materials.append(m)
    else:
        m, nt, b = principled("glass")
        b.inputs["Base Color"].default_value = srgb("#f6d2ea")
        b.inputs["Transmission Weight"].default_value = 1.0
        b.inputs["Roughness"].default_value = 0.08
        b.inputs["IOR"].default_value = 1.45
        try:
            b.inputs["Thin Film Thickness"].default_value = 420
            b.inputs["Thin Film IOR"].default_value = 1.5
        except KeyError:
            pass
        tree.data.materials.append(m)
        core, _, _ = emission("core", PINK, 6.0)
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.2, location=(0, 0, 0)); c = bpy.context.active_object
        c.data.materials.append(core); bpy.ops.object.shade_smooth()
if STYLE == "organic_dust":
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=1, location=(0, 0, -50)); dot = bpy.context.active_object
    dm, _, _ = emission("dust", srgb("#ffd6f0"), 5.0); dot.data.materials.append(dm)
    ps = tree.modifiers.new("P", "PARTICLE_SYSTEM"); st = ps.particle_system.settings
    st.count = 9000; st.frame_start = 1; st.frame_end = 1; st.lifetime = 10000
    st.emit_from = "FACE"; st.distribution = "RAND"; st.physics_type = "NO"
    st.render_type = "OBJECT"; st.instance_object = dot; st.particle_size = 0.0045; st.size_random = 0.7
    tree.show_instancer_for_render = True
if STYLE.startswith("points"):
    skin_mesh(tree, 1)
    s = soma(0.38)
    bpy.ops.object.select_all(action="DESELECT")
    for o in (tree, s):
        bpy.context.view_layer.objects.active = o
        for md in list(o.modifiers): bpy.ops.object.modifier_apply(modifier=md.name)
    tree.select_set(True); s.select_set(True); bpy.context.view_layer.objects.active = tree; bpy.ops.object.join()
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=1, location=(0, 0, -50)); dot = bpy.context.active_object
    mat = bpy.data.materials.new("dot"); mat.use_nodes = True; nt = mat.node_tree
    for n in list(nt.nodes): nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial"); em = nt.nodes.new("ShaderNodeEmission")
    pi = nt.nodes.new("ShaderNodeParticleInfo"); ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].color = PURPLE; ramp.color_ramp.elements[1].color = srgb("#14f195") if STYLE == "points_green" else BONE
    e = ramp.color_ramp.elements.new(0.45); e.color = PINK
    ramp.color_ramp.elements[1].position = 0.97
    nt.links.new(pi.outputs["Random"], ramp.inputs[0]); nt.links.new(ramp.outputs[0], em.inputs["Color"])
    em.inputs["Strength"].default_value = 2.2; nt.links.new(em.outputs[0], out.inputs[0])
    dot.data.materials.append(mat)
    ps = tree.modifiers.new("P", "PARTICLE_SYSTEM"); st = ps.particle_system.settings
    st.count = 55000; st.frame_start = 1; st.frame_end = 1; st.lifetime = 10000
    st.emit_from = "FACE"; st.distribution = "RAND"; st.use_even_distribution = True; st.physics_type = "NO"
    st.render_type = "OBJECT"; st.instance_object = dot; st.particle_size = 0.0055; st.size_random = 0.6
    tree.show_instancer_for_render = False; tree.show_instancer_for_viewport = False
    glare = 0.5
elif STYLE == "lines":
    bpy.context.view_layer.objects.active = tree; tree.select_set(True)
    bpy.ops.object.convert(target="CURVE")
    tree.data.bevel_depth = 0.0045; tree.data.bevel_resolution = 2
    m, _, _ = emission("line", PINK, 4.0); tree.data.materials.append(m)
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.16, location=(0, 0, 0)); c = bpy.context.active_object
    m2, _, _ = emission("soma", BONE, 3.0); c.data.materials.append(m2)
    glare = 0.6

# ---------- lights, camera, render
def area(name, loc, energy, color, size):
    l = bpy.data.lights.new(name, "AREA"); l.energy = energy; l.color = color[:3]; l.size = size
    o = bpy.data.objects.new(name, l); scene.collection.objects.link(o); o.location = loc
    t = bpy.data.objects.new(name + "_t", None); scene.collection.objects.link(t)
    c = o.constraints.new("TRACK_TO"); c.target = t
area("key", (-5, -6, 5), 500 if STYLE != "glass" else 900, (1, 0.94, 0.97), 3)
area("rim", (5, 5, 2), 1300, PURPLE, 4)           # backlight: makes the membrane glow
area("back", (-5, 6, -2), 1400, PINK, 4)
area("fill", (2, -7, -3), 60, PINK, 6)
world = bpy.data.worlds.new("w"); scene.world = world; world.use_nodes = True
bg = world.node_tree.nodes["Background"]
bg.inputs["Color"].default_value = srgb("#140c1c") if STYLE == "glass" else (0, 0, 0, 1)
bg.inputs["Strength"].default_value = 0.6 if STYLE == "glass" else 0.0

cam_d = bpy.data.cameras.new("cam"); cam_d.lens = 50
cam = bpy.data.objects.new("cam", cam_d); scene.collection.objects.link(cam)
rot = tree.rotation_euler.to_matrix()
pts = [rot @ v for v in verts]
lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
mid = (lo + hi) / 2; span = max(hi.x - lo.x, hi.z - lo.z)
dist = span * 0.5 / math.tan(math.atan(18 / 50)) * 1.32  # 36 mm sensor, 50 mm lens, 12% margin
cam.location = (mid.x, mid.y - dist, mid.z)
tg = bpy.data.objects.new("cam_t", None); scene.collection.objects.link(tg); tg.location = mid
cc = cam.constraints.new("TRACK_TO"); cc.target = tg
scene.camera = cam

scene.render.engine = "CYCLES"
prefs = bpy.context.preferences.addons["cycles"].preferences
try:
    prefs.compute_device_type = "METAL"; prefs.get_devices()
    for d_ in prefs.devices: d_.use = True
    scene.cycles.device = "GPU"
except Exception as e:
    print("GPU unavailable:", e)
scene.cycles.samples = SAMPLES; scene.cycles.use_denoising = True
scene.cycles.transmission_bounces = 12; scene.cycles.max_bounces = 16
scene.render.resolution_x = scene.render.resolution_y = RES
scene.render.film_transparent = False
scene.view_settings.view_transform = "Standard"
scene.render.image_settings.file_format = "PNG"
if glare and hasattr(scene, 'node_tree'):
    scene.use_nodes = True
    tree_c = scene.node_tree
    rl = tree_c.nodes.new("CompositorNodeRLayers"); comp = tree_c.nodes.get("Composite") or tree_c.nodes.new("CompositorNodeComposite")
    gl = tree_c.nodes.new("CompositorNodeGlare"); gl.glare_type = "FOG_GLOW"; gl.quality = "HIGH"; gl.size = 7
    try: gl.mix = glare - 1.0
    except Exception: pass
    tree_c.links.new(rl.outputs["Image"], gl.inputs[0]); tree_c.links.new(gl.outputs[0], comp.inputs[0])
scene.render.filepath = OUT
bpy.ops.render.render(write_still=True)
print("done", OUT)
