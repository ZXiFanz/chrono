"""Pixel map and native Tk clock. All times are monotonic except the displayed clock."""
from functools import lru_cache
import ctypes
import math
import time
import tkinter as tk

BG = '#080a12'
DIGITS = (
    '11111100011000110001100011000111111',
    '00100011000010000100001000010001110',
    '11111000010000111111100001000011111',
    '11111000010000101111000010000111111',
    '10001100011000111111000010000100001',
    '11111100001000011111000010000111111',
    '11111100001000011111100011000111111',
    '11111000010001000100001000010000100',
    '11111100011000111111100011000111111',
    '11111100011000111111000010000111111',
)
PERCENT = '110010110010000100001100001000010011010011'
ZONES = (
    (210, 160, 12, 0),
    (375, 415, 14, 3),
    (575, 130, 15, 4.3),
    (760, 270, 12.8, 1.4),
    (885, 590, 14, 5),
    (1010, 120, 13.7, 2.6),
    (1260, 90, 16, 0.5),
    (1450, 220, 12, 4),
    (1660, 95, 13, 1.1),
    (1680, 480, 14.5, 2.5),
    (1880, 140, 15, 5.3),
)
# Each row is the land mask of the 154-column illustration.
LAND = (
    0x100f8c40000000000000000180001e0000000,
    0xffe3fc3c000000000001c00e003003c000000,
    0x3fff03ecbc00000000012803f800c004000000,
    0x9fffc717a0000000000fc04fff382038000000,
    0xfff0f8e5c01e00004ffeefffffc103f000000,
    0x3fc1e139bfff803fffffffffffdc8efe00300,
    0x1f80e1fdffffc06fffffffffffffdfef001c0,
    0xc0787c1ffffffb001fffffffffffffbf390000,
    0x30723ffffefc00033fffffffffffffd99000,
    0x10205ffffc0e000187ffffffffffffe09800,
    0x100ffff801c000e3fffffffffffefdc400,
    0xe07fff000100060ffffffffffefffce00,
    0x3f02fff0000000107fffffffffffff8000,
    0x7f80ffe000000005fffffffff3ff7fe000,
    0x1ffc1ffe000000001bfffffff7e78f1f800,
    0x1cfeffff0000000009fffffff3fdde0fc00,
    0x33f3ffe0000000004fffffffcfeb887c00,
    0x1df7ffe0000000004bffffff9f84842800,
    0x1ffffc00000000063fffffffc0603c000,
    0x7fffc00000000037fffffffe101ff800,
    0x3fff800000000017ffffff3dc0bffe00,
    0x1fff000000000000fffff8f9fdffff00,
    0x1e7e000000000000bff9f3fe7fffff00,
    0x303a0000000000001f70e1fe7fffff80,
    0x233c0000000000000f20e07c7fffff80,
    0xf3f000000000000047204018ffffff80,
    0xb03c0000000000000c2204005ffffff00,
    0x7c7000000000000016040807ffffefe00,
    0x1fec000000000000014440001ffffe3e00,
    0x3f78000000000000029c90000ffffc0800,
    0x7ff0000000000000009fb00007fffc0000,
    0x1fff000000100000042df600003fff80000,
    0xffff8000002800003e55ec00001fff80000,
    0x3ffff000000000000fcc49800001fff00000,
    0x7ffff000000000005f0223000001fff80000,
    0x3fffe000000000013086bc000003fff80000,
    0x3fffe000000000020008e0000003fff80000,
    0x1fffc00000000000000000000041fff00000,
    0x1fff80000000000008a000000030fff00000,
    0xfff000000000000047800000038fff00000,
    0x7ff0000000000000cfe000004183fe00000,
    0x3ff0000000000081fff000002183fc00000,
    0x1ff0000000004103ffff00000081fc00000,
    0xff0000000002203ffff00000001f800000,
    0xff0000000000007ffff00000000f800000,
    0x7f0000000000007ffff00000000f000000,
    0x1f0000000000403fbdf000000003000000,
    0xf8000000000801fe07000000000000000,
    0x78000000000601f800000000000000000,
    0x780000000003006000000000000000000,
    0x380000000000c00000000000000000000,
    0x1300000000000602000000000000000000,
    0x300000000000100000000000000000000,
    0x600000000000000000000000000000000,
)


def clamp(x):
    return max(0., min(1., x))


def ease(x):
    x = clamp(x)
    return x*x*(3-2*x)


def noise(x, y, salt):
    v = math.sin(x*12.9898 + y*78.233 + salt*39.425)*43758.5453
    return 2*(v-math.floor(v))-1


@lru_cache(maxsize=128)
def shape(text):
    width = sum(128 if c == ':' else 325 if c == '%' else 278 for c in text) - 48
    left = 1050 - width//2
    dots = []
    for i, c in enumerate(text):
        if c == ':':
            for y in (269, 445):
                dots.append((left+17, y, 28, i, left+17))
            left += 128
            continue
        bits, cols = (PERCENT, 6) if c == '%' else (DIGITS[int(c)], 5)
        for n, bit in enumerate(bits):
            if bit == '1':
                dots.append((left+21+(n%cols)*47, 216+n//cols*47, 42, i, left+115))
        left += cols*47+43
    return tuple(dots)


@lru_cache(maxsize=256)
def scatter(x, y, j, anchor):
    delay = (7-j)*.061 + .007*(y-216)/282 + .005*(anchor+94-x)/188
    return delay, noise(x,y,1)*.027, noise(x,y,2)*58, noise(x,y,3)


def fly(point, journey):
    x,y,size,j,anchor = point
    if journey <= 0:
        return x,y,size
    if journey >= 1.07:
        return 1848+.18*(x-1050),65+.18*(y-357),size*.18
    delay,skew,dx,dy = scatter(x,y,j,anchor)
    u = clamp((journey-delay)/.625)
    spread = 16*u*u*(1-u)*(1-u)
    k = ease(u+skew*spread)
    scale = 1-.82*ease(u*1.11)
    end = 1848+.18*(anchor-1050)
    px = anchor+(end-anchor)*k+(x-anchor)*scale
    py = 357-292*ease(1-(1-u)**1.55)+(y-357)*scale
    return (px+spread*dx, py+spread*dy*min(70,py-size*scale/2-5),
            size*scale*(1-.14*spread))


def tint(a):
    return '#%02x%02x%02x' % (round(8+125*a),round(10+146*a),round(18+223*a))


PALETTE = [tint(i/100) for i in range(101)]


class MapClock(tk.Canvas):
    def __init__(self, parent, scale, animate=True):
        super().__init__(parent, width=round(700*scale), height=round(238*scale),
                         bg=BG, highlightthickness=0, bd=0)
        self.unit = scale/3
        self.max_dot = math.floor(42*self.unit)/self.unit
        self.animate = animate
        self.hires = False
        self.cells = []
        self.width, self.height = round(700*scale), round(238*scale)
        self.backdrop = tk.PhotoImage(master=self,width=self.width,height=self.height)
        self.create_image(0,0,image=self.backdrop,anchor='nw')
        # Batch the whole map in a single Tk transfer. Only the changed dots
        # need to be written to the persistent RGB buffer.
        self.pixels = bytearray(f'P6 {self.width} {self.height} 255\n'.encode())
        offset = len(self.pixels)
        self.pixels.extend(bytes.fromhex(BG[1:])*(self.width*self.height))
        self.side = max(1,round(7*self.unit))
        self.runs = [bytes.fromhex(c[1:])*self.side for c in PALETTE]
        self.dots = []
        self.created = time.perf_counter()
        self.last_map = -1
        self.prev_time = None
        self.percent = 0
        self.target = 0
        self.started = self.reached = None
        self.on_finish = None
        self.job = None
        self.deadline = 0
        # Cache each point's nearest two regions and falloff once.
        for row,mask in enumerate(LAND):
            y = 12+13*row
            for col in range(154):
                if not (mask >> col) & 1:
                    continue
                x = 50+12*col
                near = sorted(((x-u)**2+(y-v)**2,i) for i,(u,v,*_) in enumerate(ZONES))
                (d,i),(e,j) = near[:2]
                weight = 1/(1+math.exp((e-d)/26000))
                fade = ease((217-abs(x-1848))/44)*ease((132-y)/37)
                left,top,_,_ = self.box(x+3.5,y+3.5,7)
                item = tuple(offset+3*((top+k)*self.width+left) for k in range(self.side))
                self.cells.append((item,col,i,j,weight,fade))
        self.colors = [-1]*len(self.cells)
        self.bind('<Map>', self.wake)
        self.bind('<Unmap>', self.sleep)
        self.bind('<Destroy>', self.release_timer)
        self.draw(self.created)

    def box(self,x,y,size):
        s = self.unit
        w = max(1,round(size*s))
        left,top = round(x*s-w/2),round(y*s-w/2)
        return left,top,left+w,top+w

    def wake(self, event=None):
        if self.job is None:
            self.deadline = 0
            self.job = self.after(1,self.tick)

    def sleep(self, event=None):
        if self.job is not None:
            self.after_cancel(self.job)
            self.job = None
        # A minimized installer must still finish its worker.
        if self.started is not None:
            self.job = self.after(150,self.tick)

    def release_timer(self, event=None):
        if self.hires:
            ctypes.windll.winmm.timeEndPeriod(1)
            self.hires = False

    def begin(self):
        self.sleep()
        if self.animate:
            self.hires = ctypes.windll.winmm.timeBeginPeriod(1) == 0
        self.started = self.last_tick = time.perf_counter()
        self.change = -1
        self.before = ()
        self.target = self.percent = self.shown = 0
        self.reached = self.on_finish = None
        self.last_map = -1
        self.wake()

    def advance(self,n):
        self.target = max(self.target,min(n,99))

    def finish(self,callback):
        self.target = 100
        self.on_finish = callback

    def abort(self):
        self.release_timer()
        self.started = self.on_finish = self.reached = None
        self.prev_time = None
        self.last_map = -1
        self.wake()

    def paint_map(self,now,blend,amount,flash):
        waves = [math.sin(math.tau*(now-self.created)/period+phase) if self.animate else 0
                 for _,_,period,phase in ZONES]
        edge = amount*.0108+.005
        fronts = [ease((edge-(50+12*c)/2100)/.09) for c in range(154)]
        shades = [(36.5+20.5*w)*(1-blend) for w in waves]
        dirty = False
        for ix,(item,col,i,j,weight,fade) in enumerate(self.cells):
            a = shades[i]+(shades[j]-shades[i])*weight
            if blend:
                w = waves[i]+(waves[j]-waves[i])*weight
                a += blend*(18.5+10.5*w+(41+4.5*w+flash)*fronts[col])
                a *= 1-.94*blend*fade
            level = round(a)
            if self.colors[ix] != level:
                dirty = True
                data = self.runs[level]
                for pos in item:
                    self.pixels[pos:pos+len(data)] = data
                self.colors[ix] = level
        if dirty:
            self.tk.call(str(self.backdrop),'put',bytes(self.pixels),'-format','PPM')
        self.last_map = now

    def put(self,x,y,size):
        if size*self.unit < .5:
            return
        box = self.box(x,y, min(size,self.max_dot))
        mix = clamp((x-740)/1120)
        color = '#%02x%02xff' % (round(108+29*mix),round(151-15*mix))
        n = self.used
        self.used += 1
        if n == len(self.dots):
            item = self.create_rectangle(*box,fill=color,outline='')
        else:
            item,last,fg = self.dots[n]
            if box != last:
                self.coords(item,*box)
            if color != fg:
                self.itemconfigure(item,fill=color)
        current = (item,box,color)
        if n == len(self.dots):
            self.dots.append(current)
        else:
            self.dots[n] = current

    def draw(self,now):
        active = self.started is not None
        elapsed = now-self.started if active else 0
        ending = now-self.reached if self.reached is not None else 0
        journey = min(elapsed,1.65-ending) if active else 0
        if not self.animate:
            journey = 2 if active else 0
        blend = ease(journey/.86)
        pct = self.shown if active else 0
        if self.last_map < 0 or (active and now-self.last_map >= .028) or (
                self.animate and now-self.last_map >= .096):
            flash = 3.5*math.sin(math.pi*clamp(ending/.95)) if self.animate else 0
            self.paint_map(now,blend,pct,flash)
        text = time.strftime('%H:%M:%S')
        if not active and text == self.prev_time:
            return
        self.prev_time = None if active else text
        self.used = 0
        for point in shape(text):
            self.put(*fly(point,journey))
        if active and journey > .52:
            # Avoid flickering through unreadable values on fast disks.
            if pct == self.target or pct-self.percent >= 6:
                if self.percent != int(pct):
                    self.before = shape(str(self.percent)+'%')
                    self.percent = int(pct)
                    self.change = now
            digits = shape(str(self.percent)+'%')
            if journey < .98:
                for x,y,size,*_ in digits:
                    part = ease(((journey-.52)/.46-.19*(y-195)/324-.19*(x-480)/1140)/.62)
                    self.put(x+(1050-x)*.16*(1-part),y+34*(1-part),size*math.sqrt(part))
            elif self.animate and now-self.change < .045:
                part = ease((now-self.change)/.045)
                for point in self.before:
                    if point not in digits:
                        x,y,size,*_ = point
                        self.put(x,y-12*part,size*(1-part))
                for point in digits:
                    x,y,size,*_ = point
                    k = 1 if point in self.before else part
                    self.put(x,y+12*(1-k),size*k)
            else:
                for x,y,size,*_ in digits:
                    self.put(x,y,size)
        for n in range(self.used,len(self.dots)):
            item,last,fg = self.dots[n]
            if last:
                self.coords(item,0,0,0,0)
                self.dots[n] = (item,None,fg)

    def tick(self):
        self.job = None
        now = time.perf_counter()
        visible = self.winfo_ismapped()
        active = self.started is not None
        if active:
            dt = now-self.last_tick
            self.last_tick = now
            if not self.animate or not visible:
                self.shown = self.target
            elif now-self.started > .98:
                self.shown = min(self.target,self.shown+dt*135)
            if self.shown == 100:
                if self.reached is None:
                    self.reached = now
                if not visible or not self.animate or now-self.reached >= 1.65:
                    callback = self.on_finish
                    self.abort()
                    callback()
                    return
        if visible:
            self.draw(now)
        if active or visible:
            step = (.01667 if self.animate else .06) if active else (.1 if self.animate else .25)
            if not visible:
                step = .15
            self.deadline = max(now,self.deadline)+step
            self.job = self.after(max(1,round((self.deadline-time.perf_counter())*1000)),self.tick)

