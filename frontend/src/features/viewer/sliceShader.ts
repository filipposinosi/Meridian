// Custom slice shader: identical to NiiVue's default fragSliceMMShader except
// the ROI drawing (drawBitmap) is composited *after* the overlay. In the stock
// shader drawing is blended before the overlay, so an opaque DEC/RGB overlay
// (alpha≈1) fully covers the brush stroke. This version keeps the same
// background/overlay/paqd logic but moves the drawing block to the very end
// so ROIs are always on top regardless of overlay order or opacity. Used via
// nv.setCustomSliceShader().
export const PATCHED_SLICE_FRAG = `#version 300 es
precision highp int;
precision highp float;
uniform highp sampler3D volume, overlay;
uniform highp sampler3D paqd;
uniform vec4 paqdUniforms;
uniform int backgroundMasksOverlays;
uniform float overlayOutlineWidth;
uniform float overlayAlphaShader;
uniform int axCorSag;
uniform float overlays;
uniform float opacity;
uniform float drawOpacity;
uniform float drawRimOpacity;
uniform bool isAlphaClipDark;
uniform highp sampler3D drawing;
uniform highp sampler2D colormap;
in vec3 texPos;
out vec4 color;
vec4 drawColor(float scalar, float drawOpacity) {
  float nlayer = float(textureSize(colormap, 0).y);
  float layer = (nlayer - 0.5) / nlayer;
  vec4 dcolor = texture(colormap, vec2((scalar * 255.0)/256.0 + 0.5/256.0, layer)).rgba;
  dcolor.a *= drawOpacity;
  return dcolor;
}
vec4 blendRGBA(vec4 foreground, vec4 background) {
  float alphaOut = foreground.a + background.a * (1.0 - foreground.a);
  vec3 colorOut = (foreground.rgb * foreground.a + background.rgb * background.a * (1.0 - foreground.a)) / alphaOut;
  return vec4(colorOut, alphaOut);
}
float paqdEaseAlpha(float alpha) {
  float t0 = paqdUniforms[0];
  float t1 = 0.5 * (paqdUniforms[0] + paqdUniforms[1]);
  float t2 = paqdUniforms[1];
  float y0 = 0.0;
  float y1 = abs(paqdUniforms[2]);
  float y2 = abs(paqdUniforms[3]);
  if (alpha <= t0) return y0;
  else if (alpha <= t1) return mix(y0, y1, (alpha - t0) / (t1 - t0));
  else if (alpha <= t2) return mix(y1, y2, (alpha - t1) / (t2 - t1));
  else return y2;
}
void main() {
  vec4 background = texture(volume, texPos);
  color = vec4(background.rgb, opacity);
  if ((isAlphaClipDark) && (background.a == 0.0)) color.a = 0.0;
  vec4 ocolor = vec4(0.0);
  float overlayAlpha = overlayAlphaShader;
  if (overlays > 0.0) {
    ocolor = texture(overlay, texPos);
    ocolor.a *= overlayAlpha;
  }
  vec4 pcolor = texture(paqd, texPos);
  if (pcolor.a > 0.0) {
    pcolor.a = paqdEaseAlpha(pcolor.a);
    if (pcolor.a > 0.0) {
      if (paqdUniforms[3] < 0.0)
        ocolor = blendRGBA(pcolor, ocolor);
      else
        ocolor = blendRGBA(ocolor, pcolor);
    }
  }
  if (!((backgroundMasksOverlays > 0) && (background.a == 0.0))) {
    float a = color.a + ocolor.a * (1.0 - color.a);
    if (a > 0.0) {
      color.rgb = mix(color.rgb, ocolor.rgb, ocolor.a / a);
      color.a = a;
    } else if (ocolor.a > 0.0) {
      color = ocolor;
    }
  }
  float drawV = texture(drawing, texPos).r;
  vec4 dcolor = drawColor(drawV, drawOpacity);
  if (dcolor.a > 0.0) {
    if (drawRimOpacity >= 0.0) {
      vec3 vx = 1.0 / vec3(textureSize(drawing, 0));
      vec3 offsetX = dFdx(texPos);
      vec3 offsetY = dFdy(texPos);
      float L = texture(drawing, texPos - offsetX).r;
      float R = texture(drawing, texPos + offsetX).r;
      float T = texture(drawing, texPos - offsetY).r;
      float B = texture(drawing, texPos + offsetY).r;
      if (L != drawV || R != drawV || T != drawV || B != drawV)
        dcolor.a = drawRimOpacity;
    }
    color.rgb = mix(color.rgb, dcolor.rgb, dcolor.a);
    color.a = max(drawOpacity, color.a);
  }
}
`;
