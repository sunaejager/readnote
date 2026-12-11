import cairocffi as cairo, math, sys, os
def icon(size, path, pad_ratio=0.0):
    s = size
    surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, s, s)
    c = cairo.Context(surf)
    m = s*pad_ratio
    w = s-2*m
    r = w*0.225
    # rounded square
    c.new_path()
    c.arc(m+w-r, m+r, r, -math.pi/2, 0); c.arc(m+w-r, m+w-r, r, 0, math.pi/2)
    c.arc(m+r, m+w-r, r, math.pi/2, math.pi); c.arc(m+r, m+r, r, math.pi, 1.5*math.pi); c.close_path()
    g = cairo.LinearGradient(0, m, 0, m+w); g.add_color_stop_rgb(0, 0.23,0.44,0.38); g.add_color_stop_rgb(1, 0.16,0.33,0.28)
    c.set_source(g); c.fill()
    u = w/100.0
    ox, oy = m, m
    def P(x,y): return ox+x*u, oy+y*u
    # open book pages
    c.set_source_rgb(0.99,0.97,0.93)
    for side in (-1,1):
        c.new_path()
        c.move_to(*P(50,30))
        c.curve_to(*P(50+side*10,25), *P(50+side*24,24), *P(50+side*33,27))
        c.line_to(*P(50+side*33,72))
        c.curve_to(*P(50+side*24,69), *P(50+side*10,70), *P(50,75))
        c.close_path(); c.fill()
    # page lines
    c.set_source_rgba(0.16,0.33,0.28,0.35); c.set_line_width(2.2*u); c.set_line_cap(cairo.LINE_CAP_ROUND)
    for i,y in enumerate((38,46,54)):
        c.move_to(*P(23,y)); c.curve_to(*P(30,y-2), *P(38,y-2), *P(44,y+0.5)); c.stroke()
    # highlight stroke on right page
    c.set_source_rgba(1.0,0.83,0.30,0.95); c.set_line_width(5*u)
    c.move_to(*P(57,46)); c.curve_to(*P(64,44), *P(71,44), *P(76,45)); c.stroke()
    c.set_source_rgba(0.16,0.33,0.28,0.35); c.set_line_width(2.2*u)
    c.move_to(*P(57,54)); c.curve_to(*P(64,52), *P(70,52), *P(77,53)); c.stroke()
    # ribbon bookmark
    c.set_source_rgb(0.88,0.48,0.20)
    c.new_path(); c.move_to(*P(64,22)); c.line_to(*P(73,22)); c.line_to(*P(73,40)); c.line_to(*P(68.5,36)); c.line_to(*P(64,40)); c.close_path(); c.fill()
    surf.write_to_png(path)
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
for sz in (180,192,512):
    icon(sz, f"{out}/icon-{sz}.png")
icon(512, f"{out}/icon-maskable-512.png", 0)  # full-bleed rounded is fine
# mac icon set (with standard padding ~10%)
os.makedirs(f"{out}/mac", exist_ok=True)
for sz in (16,32,64,128,256,512,1024):
    icon(sz, f"{out}/mac/{sz}.png", 0.098)
