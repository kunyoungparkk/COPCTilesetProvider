# Writes epsg-sweep.json next to this script: one point in every
# non-deprecated EPSG projected and geographic 2D system, the system's WKT1 as
# PROJ writes it, and where PROJ places that point on WGS 84.
#
# tests/crs-epsg-sweep.test.ts reads it to hold Decision 6's claim that every
# file WKT the library accepts lands within 1.35 m of PROJ.
#
# Needs pyproj and nothing else; the suite never runs it:
#   python -m venv venv && venv/bin/pip install pyproj
#   venv/bin/python -I fixtures/epsg-sweep.py
import json
import os
import warnings

import pyproj
from pyproj import CRS, Transformer
from pyproj.database import get_database_metadata, query_crs_info
from pyproj.enums import PJType
from pyproj.transformer import TransformerGroup

warnings.filterwarnings('ignore')

infos = query_crs_info(
    auth_name='EPSG',
    pj_types=[PJType.PROJECTED_CRS, PJType.GEOGRAPHIC_2D_CRS],
    allow_deprecated=False,
)

systems = []
skipped = 0
for info in sorted(infos, key=lambda info: int(info.code)):
    code = int(info.code)
    try:
        crs = CRS.from_epsg(code)
        area = crs.area_of_use
        wkt = crs.to_wkt('WKT1_GDAL')
        if area is None or wkt is None:
            skipped += 1
            continue
        # The middle of the system's area of use, across the antimeridian
        # when the area straddles it.
        east = area.east if area.east >= area.west else area.east + 360
        lon = (area.west + east) / 2
        lon = lon - 360 if lon > 180 else lon
        lat = (area.south + area.north) / 2
        x, y = Transformer.from_crs(4326, code, always_xy=True).transform(lon, lat)
        # The transformation PROJ itself would pick, minus "ballpark" ones,
        # which ignore the datum shift and are no truth to measure against.
        group = TransformerGroup(code, 4326, always_xy=True)
        best = next((t for t in group.transformers if 'allpark' not in t.description), None)
        if best is None:
            skipped += 1
            continue
        truth_lon, truth_lat = best.transform(x, y)
        if any(value != value for value in (x, y, truth_lon, truth_lat)):  # NaN
            skipped += 1
            continue
    except Exception:
        skipped += 1
        continue
    systems.append(dict(code=code, name=crs.name, x=x, y=y, lon=truth_lon, lat=truth_lat, wkt=wkt))

generator = dict(
    pyproj=pyproj.__version__,
    proj=pyproj.proj_version_str,
    epsg=get_database_metadata('EPSG.VERSION'),
)
path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'epsg-sweep.json')
# One system per line, so regenerating against a newer PROJ shows in a diff
# which systems moved.
with open(path, 'w', encoding='utf-8', newline='\n') as out:
    out.write('{"generator": ' + json.dumps(generator) + ',\n"systems": [\n')
    out.write(',\n'.join(json.dumps(system, ensure_ascii=False) for system in systems))
    out.write('\n]}\n')
print(f'{len(systems)} systems written, {skipped} skipped (no area of use, no WKT1, or no non-ballpark transformation)')
