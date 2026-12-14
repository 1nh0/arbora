import ctypes as C,ctypes.util,os,struct,zlib,time
class XImage(C.Structure):
 _fields_=[('width',C.c_int),('height',C.c_int),('xoffset',C.c_int),('format',C.c_int),('data',C.c_void_p),('byte_order',C.c_int),('bitmap_unit',C.c_int),('bitmap_bit_order',C.c_int),('bitmap_pad',C.c_int),('depth',C.c_int),('bytes_per_line',C.c_int),('bits_per_pixel',C.c_int),('red_mask',C.c_ulong),('green_mask',C.c_ulong),('blue_mask',C.c_ulong)]
class Native:
 def __init__(self):
  self.x=C.CDLL(ctypes.util.find_library('X11'));self.t=C.CDLL(ctypes.util.find_library('Xtst'))
  self.x.XOpenDisplay.argtypes=[C.c_char_p];self.x.XOpenDisplay.restype=C.c_void_p;self.d=self.x.XOpenDisplay(None);assert self.d
  self.x.XDefaultRootWindow.argtypes=[C.c_void_p];self.x.XDefaultRootWindow.restype=C.c_ulong
  self.x.XFlush.argtypes=[C.c_void_p]
  self.t.XTestFakeMotionEvent.argtypes=[C.c_void_p,C.c_int,C.c_int,C.c_int,C.c_ulong]
  self.t.XTestFakeButtonEvent.argtypes=[C.c_void_p,C.c_uint,C.c_int,C.c_ulong]
  self.t.XTestFakeKeyEvent.argtypes=[C.c_void_p,C.c_uint,C.c_int,C.c_ulong]
  self.x.XStringToKeysym.argtypes=[C.c_char_p];self.x.XStringToKeysym.restype=C.c_ulong
  self.x.XKeysymToKeycode.argtypes=[C.c_void_p,C.c_ulong];self.x.XKeysymToKeycode.restype=C.c_uint
 def click(self,x,y):
  self.t.XTestFakeMotionEvent(self.d,-1,x,y,0);self.t.XTestFakeButtonEvent(self.d,1,1,0);self.t.XTestFakeButtonEvent(self.d,1,0,0);self.x.XFlush(self.d)
 def key(self,name):
  key=self.x.XKeysymToKeycode(self.d,self.x.XStringToKeysym(name.encode()));assert key
  self.t.XTestFakeKeyEvent(self.d,key,1,0);self.t.XTestFakeKeyEvent(self.d,key,0,0);self.x.XFlush(self.d)
 def screenshot(self,path,w=1280,h=1024):
  self.x.XGetImage.argtypes=[C.c_void_p,C.c_ulong,C.c_int,C.c_int,C.c_uint,C.c_uint,C.c_ulong,C.c_int];self.x.XGetImage.restype=C.POINTER(XImage)
  self.x.XDestroyImage.argtypes=[C.POINTER(XImage)]
  im=self.x.XGetImage(self.d,self.x.XDefaultRootWindow(self.d),0,0,w,h,C.c_ulong(-1).value,2);assert im
  a=im.contents;assert a.bits_per_pixel==32 and a.byte_order==0
  data=C.string_at(a.data,a.bytes_per_line*h);raw=b''.join(b'\0'+b''.join(bytes((data[i+2],data[i+1],data[i])) for i in range(y*a.bytes_per_line,y*a.bytes_per_line+w*4,4)) for y in range(h))
  def chunk(t,d):return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
  open(path,'wb').write(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(raw))+chunk(b'IEND',b''));self.x.XDestroyImage(im)
if __name__=='__main__':
 import sys
 n=Native();n.screenshot(sys.argv[1])
# Keyboard helpers use XTest input on the isolated Xvfb display, never host input.
def _combo(self,modifier,key):
 def code(name):return self.x.XKeysymToKeycode(self.d,self.x.XStringToKeysym(name.encode()))
 a,b=code(modifier),code(key);assert a and b
 for k,down in [(a,1),(b,1),(b,0),(a,0)]:self.t.XTestFakeKeyEvent(self.d,k,down,0)
 self.x.XFlush(self.d)
def _type_ascii(self,text):
 assert all(c.islower() or c.isdigit() or c in '/.-' for c in text)
 for char in text:
  key=self.x.XKeysymToKeycode(self.d,ord(char));assert key
  self.t.XTestFakeKeyEvent(self.d,key,1,0);self.t.XTestFakeKeyEvent(self.d,key,0,0)
 self.x.XFlush(self.d)
Native.combo=_combo
Native.type_ascii=_type_ascii
def _region(self,x,y,w,h):
 self.x.XGetImage.argtypes=[C.c_void_p,C.c_ulong,C.c_int,C.c_int,C.c_uint,C.c_uint,C.c_ulong,C.c_int];self.x.XGetImage.restype=C.POINTER(XImage);self.x.XDestroyImage.argtypes=[C.POINTER(XImage)]
 im=self.x.XGetImage(self.d,self.x.XDefaultRootWindow(self.d),x,y,w,h,C.c_ulong(-1).value,2);assert im
 a=im.contents;assert a.bits_per_pixel==32
 raw=C.string_at(a.data,a.bytes_per_line*h);rows=[raw[i*a.bytes_per_line:i*a.bytes_per_line+w*4] for i in range(h)];self.x.XDestroyImage(im);return rows

def _toolbar(self):
 # Pin is awaited in a fixed 1100px disposable browser window. Capture the
 # default probe T glyph once. Match its actual pixels thereafter because
 # Chromium inserts a Downloads toolbar button and moves extension actions.
 if not hasattr(self,'_action_glyph'):
  self._action_glyph=self.region(957,68,10,10)
 matches=[]
 for _ in range(50):
  rows=self.region(500,68,560,10)
  matches=[x for x in range(550) if all(row[x*4:(x+10)*4]==ref for row,ref in zip(rows,self._action_glyph))]
  if matches:break
  time.sleep(.05)
 assert len(matches)==1,('Unique toolbar glyph not found',matches)
 self.click(500+matches[0]+5,73)
Native.region=_region
Native.toolbar=_toolbar
