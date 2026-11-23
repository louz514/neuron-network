# Neuron Network hero: a 3D neuron shaped after the brand mark, in the brand board's
# graphic-system material (glossy, pink crests, purple shadows) on Deep Black.
#   blender -b -P neuron.py -- <out.png> [frames|still] [res]
import bpy, math, sys, random
from mathutils import Vector

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
OUT = argv[0] if argv else "/tmp/neuron.png"
MODE = argv[1] if len(argv) > 1 else "still"
RES = int(argv[2]) if len(argv) > 2 else 1600

random.seed(7)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

# ---- skeleton, traced from site/brand/neuron-mark.png (215x202 px), x right, y down
S = 40.0
def P(px, py, z=0.0):
    return Vector(((px - 84) / S, z, (90 - py) / S))  # Blender: X right, Y depth, Z up

SOMA = P(84, 90)
# each dendrite: base direction point, fork point, tips (with depth for 3D)
DENDRITES = [
    [P(74, 60, 0.05), P(70, 42, 0.12), [P(84, 8, 0.35), P(44, 24, -0.2)]],
    [P(104, 70, -0.05), P(118, 50, -0.15), [P(127, 18, -0.4), P(153, 44, 0.2)]],
    [P(62, 86, 0.1), P(34, 82, 0.2), [P(17, 58, 0.45), P(6, 92, -0.1)]],
    [P(70, 108, -0.1), P(54, 122, -0.2), [P(20, 127, 0.1), P(40, 152, -0.45)]],
    [P(92, 114, 0.1), P(98, 138, 0.25), [P(84, 168, 0.5), P(118, 154, 0.05)]],
]
AXON = [P(108, 98), P(140, 102, -0.05), P(164, 107, -0.1), P(181, 117, -0.1), P(190, 135, 0.0), P(191, 152, 0.05), P(185, 163, 0.1)]
TERMINALS = [P(153, 190, -0.3), P(203, 180, 0.3), P(206, 160, -0.15)]
MYELIN = [(1, 2), (2, 3), (3, 4), (4, 5)]  # capsules between these axon points

def mesh_obj(name, verts, edges, radii, roots=(0,)):
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in verts], edges, [])
    ob = bpy.data.objects.new(name, me)
    scene.collection.objects.link(ob)
    ob.modifiers.new("Skin", "SKIN")
    sv = me.skin_vertices[0].data
    for i, r in enumerate(radii):
        sv[i].radius = (r, r)
        sv[i].use_root = i in roots
    sub = ob.modifiers.new("Sub", "SUBSURF"); sub.levels = 2; sub.render_levels = 2
    return ob

def sphere(name, loc, r, scale=(1, 1, 1)):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=r, location=loc, segments=96, ring_count=48)
    ob = bpy.context.active_object; ob.name = name; ob.scale = scale
    return ob

def bez(a, b, c, n):  # quadratic curve points a->c via b
    return [a.lerp(b, t).lerp(b.lerp(c, t), t) for t in [i / n for i in range(n + 1)]]

parts = []
# dendrites as skinned trees, tapering, with round tips
for base, fork, tips in DENDRITES:
    stem = bez(SOMA, base, fork, 6)
    verts = list(stem); radii = [0.3 - 0.15 * (i / 6) for i in range(7)]
    edges = [(i, i + 1) for i in range(6)]
    for tip in tips:
        side = (tip - fork).cross(Vector((0, 1, 0))).normalized()
        mid = fork.lerp(tip, 0.5) + side * random.uniform(-0.16, 0.16) + Vector((0, random.uniform(-0.15, 0.15), 0))
        seg = bez(fork, mid, tip, 5)[1:]
        start = len(verts); verts += seg
        radii += [0.14 - 0.06 * (i / 5) for i in range(1, 6)]
        edges += [(6, start)] + [(start + i, start + i + 1) for i in range(len(seg) - 1)]
        parts.append(sphere("tip", tip, 0.2))
    parts.append(mesh_obj("dendrite", verts, edges, radii))

# axon: a thin strand, the myelin segments (the mark's dashes), and the terminal branches
strand = []
for i in range(len(AXON) - 2):
    strand += bez(AXON[i], (AXON[i] + AXON[i + 1]) / 2, AXON[i + 1], 4)[:-1]
strand.append(AXON[-2]); strand.append(AXON[-1])
parts.append(mesh_obj("axon", [SOMA] + strand, [(i, i + 1) for i in range(len(strand))], [0.24] + [0.075] * len(strand)))
hub = AXON[-1]
for t in TERMINALS:
    mid = hub.lerp(t, 0.5) + Vector((0, random.uniform(-0.1, 0.1), 0))
    seg = bez(hub, mid, t, 5)
    parts.append(mesh_obj("term", seg, [(i, i + 1) for i in range(5)], [0.1 - 0.035 * (i / 5) for i in range(6)]))
    parts.append(sphere("tip", t, 0.18))
parts.append(sphere("soma", SOMA, 0.58, (1, 0.8, 1)))

# apply modifiers, join, voxel-remesh into one organic surface, smooth
for ob in parts:
    bpy.context.view_layer.objects.active = ob
    for m in list(ob.modifiers):
        bpy.ops.object.modifier_apply(modifier=m.name)
bpy.ops.object.select_all(action="DESELECT")
for ob in parts: ob.select_set(True)
bpy.context.view_layer.objects.active = parts[-1]
bpy.ops.object.join()
body = bpy.context.active_object; body.name = "neuron"
rm = body.modifiers.new("Remesh", "REMESH"); rm.mode = "VOXEL"; rm.voxel_size = 0.011
sm = body.modifiers.new("Smooth", "SMOOTH"); sm.factor = 0.8; sm.iterations = 18
bpy.ops.object.modifier_apply(modifier="Remesh"); bpy.ops.object.modifier_apply(modifier="Smooth")
# the soma's dimple (the mark's ring), cut once the surface is one closed mesh, then softened
cut = sphere("cut", SOMA + Vector((0, -0.6, 0.0)), 0.3)
bpy.context.view_layer.objects.active = body
bo = body.modifiers.new("Dimple", "BOOLEAN"); bo.operation = "DIFFERENCE"; bo.object = cut; bo.solver = "EXACT"
bpy.ops.object.modifier_apply(modifier="Dimple")
bpy.data.objects.remove(cut)
rm2 = body.modifiers.new("Remesh2", "REMESH"); rm2.mode = "VOXEL"; rm2.voxel_size = 0.008
sm2 = body.modifiers.new("Smooth2", "SMOOTH"); sm2.factor = 0.7; sm2.iterations = 10
bpy.ops.object.modifier_apply(modifier="Remesh2"); bpy.ops.object.modifier_apply(modifier="Smooth2")
bpy.ops.object.shade_smooth()
body.data.materials.clear()

# myelin capsules, separate like the mark's dashes
caps = []
for a, b in MYELIN:
    pa, pb = AXON[a], AXON[b]
    d = pb - pa
    bpy.ops.mesh.primitive_uv_sphere_add(radius=1, location=(pa + pb) / 2, segments=96, ring_count=48)
    c = bpy.context.active_object
    c.scale = (d.length * 0.44, 0.19, 0.19)
    c.rotation_mode = "QUATERNION"; c.rotation_quaternion = Vector((1, 0, 0)).rotation_difference(d.normalized())
    bpy.ops.object.shade_smooth()
    caps.append(c)

# nucleus: a small inset sphere on the front of the soma
nuc = sphere("nucleus", SOMA + Vector((0, -0.18, 0.0)), 0.2)
bpy.ops.object.shade_smooth()

# ---- material: glossy pink with purple at the grazing edges (the board's graphic system)
def srgb(h):
    h = h.lstrip("#"); c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple((x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4) for x in c) + (1,)
PINK, PURPLE, DEEP = srgb("#e88ccb"), srgb("#9945ff"), srgb("#5b1fb0")

def make_mat(name, base, edge, rough=0.28, coat=0.6, pulse=False):
    m = bpy.data.materials.new(name); m.use_nodes = True
    nt = m.node_tree; bsdf = nt.nodes["Principled BSDF"]
    lw = nt.nodes.new("ShaderNodeLayerWeight"); lw.inputs["Blend"].default_value = 0.15
    mix = nt.nodes.new("ShaderNodeMix"); mix.data_type = "RGBA"
    mix.inputs[6].default_value = base; mix.inputs[7].default_value = edge
    nt.links.new(lw.outputs["Facing"], mix.inputs[0])
    nt.links.new(mix.outputs[2], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = rough
    bsdf.inputs["Subsurface Weight"].default_value = 0.4
    bsdf.inputs["Subsurface Radius"].default_value = (0.9, 0.35, 0.6)
    bsdf.inputs["Subsurface Scale"].default_value = 0.14
    bsdf.inputs["Coat Weight"].default_value = coat
    bsdf.inputs["Coat Roughness"].default_value = 0.12
    if pulse:
        # distance from the soma (object space) minus a growing radius -> a soft band
        tc = nt.nodes.new("ShaderNodeTexCoord")
        sub = nt.nodes.new("ShaderNodeVectorMath"); sub.operation = "SUBTRACT"; sub.inputs[1].default_value = SOMA
        ln = nt.nodes.new("ShaderNodeVectorMath"); ln.operation = "LENGTH"
        R = nt.nodes.new("ShaderNodeValue"); R.name = "pulse_r"
        d = nt.nodes.new("ShaderNodeMath"); d.operation = "SUBTRACT"
        a = nt.nodes.new("ShaderNodeMath"); a.operation = "ABSOLUTE"
        w = nt.nodes.new("ShaderNodeMath"); w.operation = "DIVIDE"; w.inputs[1].default_value = 0.35
        f = nt.nodes.new("ShaderNodeMapRange"); f.inputs["From Min"].default_value = 0; f.inputs["From Max"].default_value = 1
        f.inputs["To Min"].default_value = 1; f.inputs["To Max"].default_value = 0; f.interpolation_type = "SMOOTHSTEP"
        k = nt.nodes.new("ShaderNodeMath"); k.operation = "MULTIPLY"; k.inputs[1].default_value = 1.1
        nt.links.new(tc.outputs["Object"], sub.inputs[0]); nt.links.new(sub.outputs[0], ln.inputs[0])
        nt.links.new(ln.outputs["Value"], d.inputs[0]); nt.links.new(R.outputs[0], d.inputs[1])
        nt.links.new(d.outputs[0], a.inputs[0]); nt.links.new(a.outputs[0], w.inputs[0])
        nt.links.new(w.outputs[0], f.inputs["Value"]); nt.links.new(f.outputs["Result"], k.inputs[0])
        nt.links.new(k.outputs[0], bsdf.inputs["Emission Strength"])
        bsdf.inputs["Emission Color"].default_value = srgb("#ffd9f0")
        R.outputs[0].default_value = -5
    return m
body_mat = make_mat("neuron", PINK, PURPLE, pulse=True)
nuc_mat = make_mat("nucleus", PINK, PURPLE, 0.2, 0.9)
body.data.materials.append(body_mat)
for c in caps: c.data.materials.append(body_mat)
nuc.data.materials.append(nuc_mat)

# group and pose it in 3D
root = bpy.data.objects.new("root", None); scene.collection.objects.link(root)
for ob in [body, nuc] + caps:
    ob.parent = root
root.location = (-0.55, 0, 0.25)
root.rotation_euler = (math.radians(16), math.radians(-18), math.radians(-8))

# ---- lights and camera
def area(name, loc, energy, color, size, target=(0, 0, 0)):
    l = bpy.data.lights.new(name, "AREA"); l.energy = energy; l.color = color[:3]; l.size = size
    o = bpy.data.objects.new(name, l); scene.collection.objects.link(o); o.location = loc
    tr = o.constraints.new("TRACK_TO"); t = bpy.data.objects.new(name + "_t", None)
    scene.collection.objects.link(t); t.location = target; tr.target = t
    return o
area("key", (-5, -6, 6), 640, (1, 0.92, 0.94), 3)
area("rim", (6, 5, 1), 1000, srgb("#9945ff"), 4)
area("back", (-6, 5, -2), 900, srgb("#e88ccb"), 4)
area("fill", (3, -7, -3), 90, srgb("#e88ccb"), 7)
def strip(name, loc, energy, color, sx, sy, target=(0, 0, 0)):
    o = area(name, loc, energy, color, sx, target); o.data.shape = "RECTANGLE"; o.data.size = sx; o.data.size_y = sy
    return o
strip("strip_l", (-6, -4, 1.5), 260, (1, 0.96, 0.99), 0.5, 7)
strip("strip_top", (1, -3, 7), 180, (1, 0.97, 1), 8, 0.5)

world = bpy.data.worlds.new("w"); scene.world = world; world.use_nodes = True
world.node_tree.nodes["Background"].inputs["Color"].default_value = (0, 0, 0, 1)
world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0

cam_d = bpy.data.cameras.new("cam"); cam_d.lens = 52
cam = bpy.data.objects.new("cam", cam_d); scene.collection.objects.link(cam)
cam.location = (-0.6, -10.5, -1.4)
ct = cam.constraints.new("TRACK_TO"); tgt = bpy.data.objects.new("cam_t", None); scene.collection.objects.link(tgt)
tgt.location = (0.15, 0, -0.1); ct.target = tgt
scene.camera = cam

# ---- render settings: Cycles on the GPU (Metal), transparent film
scene.render.engine = "CYCLES"
prefs = bpy.context.preferences.addons["cycles"].preferences
try:
    prefs.compute_device_type = "METAL"; prefs.get_devices()
    for d in prefs.devices: d.use = True
    scene.cycles.device = "GPU"
except Exception as e:
    print("GPU unavailable:", e)
scene.cycles.samples = int(argv[4]) if len(argv) > 4 else 160
scene.cycles.use_denoising = True
scene.cycles.denoiser = "OPENIMAGEDENOISE"
scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
scene.cycles.denoising_prefilter = "ACCURATE"
scene.cycles.use_adaptive_sampling = True
scene.cycles.adaptive_threshold = 0.006
scene.cycles.max_bounces = 12; scene.cycles.glossy_bounces = 6; scene.cycles.transmission_bounces = 6
scene.render.use_persistent_data = True
scene.render.film_transparent = True
scene.render.resolution_x = RES; scene.render.resolution_y = RES
scene.view_settings.view_transform = "Standard"
scene.view_settings.look = "None"
scene.view_settings.exposure = 0.0
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGBA"

fps = 24; n = 120; PULSE = 60  # a 5-second seamless loop with two pulses
scene.render.fps = fps; scene.frame_start = 1; scene.frame_end = n
base = root.rotation_euler.copy()
rnode = body_mat.node_tree.nodes["pulse_r"].outputs[0]
for fr in range(1, n + 1):
    t = (fr - 1) / n * 2 * math.pi
    root.rotation_euler = (base.x + math.radians(4) * math.sin(t), base.y + math.radians(9) * math.sin(t + 0.6), base.z + math.radians(2) * math.cos(t))
    root.location = (-0.55, 0, 0.25 + 0.05 * math.sin(2 * t))
    root.keyframe_insert("rotation_euler", frame=fr); root.keyframe_insert("location", frame=fr)
    ph = ((fr - 1) % PULSE) / PULSE
    rnode.default_value = -0.6 + ph * 6.0
    rnode.keyframe_insert("default_value", frame=fr)
if MODE == "frames":
    scene.render.filepath = OUT
    bpy.ops.render.render(animation=True)
else:
    scene.frame_set(int(argv[3]) if len(argv) > 3 else 1)
    scene.render.filepath = OUT
    bpy.ops.render.render(write_still=True)
print("done", OUT)
