#!/bin/sh
# Regenerates the raster fixtures (spec 9.9): Ghostscript writes PWG raster, Apple raster (URF) and a reference PGM
# of the same 50 × 30 mm page at 203 dpi. Run: docker run --rm -v "$PWD:/w" -w /w debian:bookworm sh make.sh
set -e
apt-get update -qq >/dev/null && apt-get install -y -qq ghostscript >/dev/null
cat > page.ps <<'PS'
%!PS
<< /PageSize [141.73 85.04] >> setpagedevice
2 setlinewidth 4 4 133.73 77.04 rectstroke
0.5 setgray 20 20 40 40 rectfill
0 setgray /Helvetica-Bold findfont 14 scalefont setfont 70 40 moveto (Tagwerk) show
showpage
PS
gs -q -dSAFER -dBATCH -dNOPAUSE -r203 -sDEVICE=pwgraster -dcupsColorSpace=18 -dcupsBitsPerColor=8 -sOutputFile=page-sgray8.pwg page.ps
gs -q -dSAFER -dBATCH -dNOPAUSE -r203 -sDEVICE=pwgraster -dcupsColorSpace=3 -dcupsBitsPerColor=1 -sOutputFile=page-black1.pwg page.ps
gs -q -dSAFER -dBATCH -dNOPAUSE -r203 -sDEVICE=appleraster -dcupsColorSpace=18 -dcupsBitsPerColor=8 -sOutputFile=page-gray8.urf page.ps
gs -q -dSAFER -dBATCH -dNOPAUSE -r203 -sDEVICE=pgmraw -sOutputFile=page.pgm page.ps
gs -q -dSAFER -dBATCH -dNOPAUSE -sDEVICE=pdfwrite -sOutputFile=page.pdf page.ps
rm page.ps
ls -l
