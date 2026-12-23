// Normalised coordinates have their origin at the upper left. All radii are in
// units of the short side, so the same keyframe fits portrait and landscape.
export const vertex = `#version 300 es
out vec2 uv;
void main(){
  vec2 p = vec2(gl_VertexID == 1 ? 2. : 0., gl_VertexID == 2 ? 2. : 0.);
  uv = vec2(p.x,1.-p.y);
  gl_Position = vec4(p*2.-1.,0.,1.);
}`;

export const fragment = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 pixel;
uniform sampler2D glyph;
uniform vec2 size;
uniform float time, cover, rings;
uniform vec4 balls[3]; // centre, radius, opacity
uniform vec3 hues[3];

float sat(float v) { return clamp(v,0.,1.); }
float sq(float v) { return v*v; }
const float tau = 6.2831853;

vec3 word(vec2 unit) {
  float width = min(1.17*size.y/size.x,mix(.91,.84,smoothstep(.8,1.55,size.x/size.y)));
  vec2 p = (uv-vec2(.5,.412)) * unit / (unit.x*width*(.96+.04*cover));
  p = p*920. + vec2(460.,112.);
  if(p.y < -12. || p.y > 465.) return vec3(0.);
  vec2 coord = (p+vec2(52.,48.))/vec2(1024.,512.);
  // The glyph texture contains ink, a broad inner bevel and a thin rim.
  // Sample a wider mip and stretch the falloff vertically towards the baseline.
  float melt = smoothstep(88.,308.,p.y);
  float blur = 1. + 78.*melt + 25.*(1.-cover);
  float level = log2(blur);
  vec2 dy = vec2(0.,(blur-1.)*.36/512.);
  vec3 field = vec3(0.);
  float weight = 0.;
  for(int tap=-7;tap<=7;tap++) {
    float f = float(tap);
    float w = exp(-f*f*.07);
    field += w*textureLod(glyph,coord+dy*f,level).rgb;
    weight += w;
  }
  field /= weight;
  vec2 q = p / vec2(920.,266.);
  float t = time*.72;
  float x = q.x + .048*sin(5.*q.y+t) + .064*sin(8.*q.x-t) + .027*sin(15.*q.x+1.32*t);
  float y = q.y + .19*cos(7.*q.x+.92*t) + .12*sin(11.*q.x-t);
  float warmth = exp(-sq((x-.53-.10*sin(t*.8))/.235));
  float fire = exp(-sq((y-.24)/.39)-sq((x-.51)/.27));
  float blue = .5+.5*sin(14.*x+2.7*y+t*.65);
  vec3 cool = mix(vec3(.88,.033,.33),vec3(.26,.44,1.),smoothstep(.14,.91,blue));
  vec3 ink = mix(cool,vec3(1.,.035,.31),warmth);
  ink = mix(ink,vec3(1.,.47,.07),fire);
  ink *= mix(.51+.49*smoothstep(-.68,.38,cos(x*18.+y*3.-t)),1.,warmth);
  ink *= 1.-.70*smoothstep(.39,1.30,q.y);
  vec3 pink = mix(vec3(.94,.12,.86),vec3(.42,.58,1.),.5+.5*sin(x*18.+t));
  vec3 edge = field.g*vec3(1.,.32,.91) + field.b*pink;
  vec3 col = ink*field.r + edge*(1.-ink*.83);
  return col*(1.-smoothstep(185.,431.,p.y)) * smoothstep(.54,1.,cover);
}

vec3 sphere(vec3 back,vec4 ball,vec3 tint,vec2 unit,float seed) {
  vec2 p = (uv-ball.xy)*unit / ball.z;
  float r = length(p);
  if(r>2.45) return back;
  float a = atan(p.y,p.x+.00001);
  float phase = tau*time/8.+seed;
  float breath = .5+.5*cos(phase);
  float lower = smoothstep(.02,.98,p.y+.09*sin(phase));
  float softness = 1./(ball.z*min(size.x,size.y))+.18*lower*(1.-.5*breath);
  float coverDisc = 1.-smoothstep(1.-softness,1.+softness,r);
  vec2 light = vec2(sin(phase)*.64,-.86);
  float z = sqrt(max(0.,1.-r*r));
  float band = dot(light,p) + .31*z + .14*sin(4.*p.x+phase);
  float travel = .5+.5*cos(band*3.8-1.3*phase);
  float turn = .5+.5*cos(a*2.-phase);
  vec3 accent = mix(vec3(.28,.035,1.),vec3(1.,.012,.21),smoothstep(.10,.38,tint.g));
  vec3 body = mix(tint,accent,.51*travel);
  body *= .52+.40*band+.18*travel+.14*breath;
  body += (.08+.24*turn)*smoothstep(.54,1.08,r)*tint;
  body += .19*vec3(.29,.15,.83)*exp(-sq((p.y+.24*sin(phase))/.42));
  // A ring just behind the opaque disc, spilling farther on the lit side.
  float outside = max(0.,r-1.);
  vec3 rim = mix(tint,vec3(1.,.67,.95),.34+.42*turn);
  vec3 lightField = rim*exp2(-outside/(.106+.064*breath))*(.67+.32*turn);
  lightField += vec3(.56,.48,.36)*exp(-outside*14.)*smoothstep(-.1,1.,band);
  lightField *= (1.-smoothstep(1.78,2.45,r));
  vec3 edge = mix(lightField+back,body,coverDisc);
  edge += rim*.35*lower*exp(-sq((r-.95)/(.07+softness)));
  return mix(back,edge,ball.w);
}

void main(){
  vec2 unit = size/min(size.x,size.y);
  vec3 c = vec3(0.);
  for (int i=0;i<3;i++){
    if(balls[i].w>.001) c=sphere(c,balls[i],hues[i],unit,float(i)*1.95);
  }
  if(rings>0.){
    float r=length((uv-.5)*unit);
    float wave=cos(13.*r-time*.77);
    vec3 end=mix(vec3(.13,.07,.62),vec3(.29,.22,1.),smoothstep(.08,.69,r));
    end+=vec3(.43,.45,.18)*exp(-sq((r-.37-.04*wave)/.081));
    c=mix(c,end,rings);
  }
  if(cover>.54) c+=word(unit);
  float dither = fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))))-.5;
  pixel=vec4(c + dither*.006,1.);
}`;
