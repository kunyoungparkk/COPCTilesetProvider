import * as Cesium from 'cesium';
import { COPCTilesetProvider } from 'copc-tileset-provider';

// The page streams one of two listed files, picked by `?data=`, each straight
// from its public bucket, cross-origin, which is the demo's point: nothing is copied
// or re-hosted for this page to work. Autzen, the default, is small enough to
// open anywhere. Montréal is what streaming is for: a file far too big to
// download, of which a view reads a fraction. The panel switches between them
// by reloading the page, so each run holds one provider and every number on
// screen is about one file.
const DATASETS = {
  autzen: {
    // The classic LiDAR test scene, stored in EPSG:2992 (Oregon Statewide
    // Lambert, international feet).
    url: 'https://s3.amazonaws.com/hobu-lidar/autzen-classified.copc.laz',
    size: '81 MB',
    // Geoid height at Autzen (44.0587, -123.0687), from NOAA's NGS geoid
    // service. Autzen's Z is NAVD88 orthometric, so without this the points
    // sit that far above the terrain they were surveyed on. The value belongs
    // to this dataset's location, not to the library.
    geoidHeight: -23.333,
    // CC BY 4.0 (github.com/PDAL/data, autzen/), which asks for credit
    // wherever it is shown, and Hobu, Inc. hosts the copy streamed here.
    credit:
      'Autzen lidar: Watershed Sciences, Inc. (2010), classified and hosted by ' +
      '<a href="https://hobu.co">Hobu, Inc.</a> · ' +
      '<a href="https://github.com/PDAL/data/tree/main/autzen">PDAL/data</a> · ' +
      '<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>',
    hasColour: true,
    // Sampled over the first nine nodes: median 5,376, 95th percentile 42,752.
    intensityCeiling: 43000,
  },
  montreal: {
    // The island of Montréal's 2015 aerial survey: 51.9 GB, 9.7 billion
    // points, in NAD83(CSRS) / MTM zone 8 (EPSG:2950).
    url: 'https://s3.amazonaws.com/hobu-lidar/montreal-2015.copc.laz',
    size: '51.9 GB',
    // Z is CGVD28 orthometric (the dataset page). Measured rather than looked
    // up: the median of Cesium World Terrain's height minus the file's Z over
    // 42 ground-class points across the island, 2026-12-19, quartiles -31.7
    // and -30.3 m. EGM2008 puts the geoid at -31.4 m downtown.
    geoidHeight: -30.7,
    // CC BY 4.0, credited as its dataset page asks; Hobu, Inc. hosts the COPC
    // copy streamed here.
    credit:
      'Montréal lidar: Ville de Montréal, ' +
      '<a href="https://www.donneesquebec.ca/recherche/dataset/vmtl-lidar-aerien-2015">' +
      'LiDAR aérien 2015</a>, Données Québec, hosted by ' +
      '<a href="https://hobu.co">Hobu, Inc.</a> · ' +
      '<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>',
    // LAS point format 6, which has no colour fields.
    hasColour: false,
    // Sampled over the first nine nodes: median 13,107, 95th percentile 55,704.
    intensityCeiling: 56000,
    // The header's Z runs from -1,536 m to 417 m, stray returns at both ends,
    // so a ramp over it would put the whole city in one colour. These are the
    // 1st and 99th percentiles of Z over the same nine nodes.
    zRange: [5.6, 111.8],
    // Downtown and Mount Royal from the south-east, looking north-north-west.
    view: { longitude: -73.565, latitude: 45.488, height: 1400, heading: 330, pitch: -30 },
  },
};
// `?url=` opens any other COPC file instead, so someone who has one can try it
// here before installing anything: the page is the same, only the address
// changes. What a listed dataset states by hand, such a file cannot, so the
// page falls back to what it can learn or leave out. `&geoidHeight=` is the
// one value it cannot guess (OVERVIEW §6: no automatic geoid); without it the
// file's heights are read as ellipsoidal, and the library warns when the file
// declares a vertical datum. Only http(s) is taken: the address also becomes
// a link in the credit bar.
const params = new URLSearchParams(location.search);
const ownUrl = httpUrl(params.get('url'));
const dataName = ownUrl ? undefined : params.get('data') === 'montreal' ? 'montreal' : 'autzen';
const dataset = ownUrl
  ? ownDataset(ownUrl, Number(params.get('geoidHeight')) || undefined)
  : DATASETS[dataName];

function httpUrl(text) {
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : undefined;
  } catch {
    return undefined;
  }
}

function ownDataset(url, geoidHeight) {
  const name = decodeURIComponent(url.pathname.split('/').pop() || url.hostname);
  // The licence is unknown here, so the credit names the file and where it
  // lives, and the attribution its licence asks for stays with whoever
  // shares the link. Built as an element so the address is never read as
  // markup.
  const link = document.createElement('a');
  link.href = url.href;
  link.textContent = name;
  const dataset = {
    url: url.href,
    name,
    size: undefined,
    geoidHeight,
    credit: `Data: ${link.outerHTML}`,
    // Unknown until the root tile is read. Starting unstyled lets the library
    // colour a file that has no colour by height (Decision 6), which is the
    // right first picture either way.
    hasColour: true,
    // The full 16-bit range: a file's own spread is not known in advance.
    intensityCeiling: 65535,
  };
  // For the counter's "of …", which reads it on every frame, so the file's
  // first read never waits for this answer.
  fileSize(url.href).then((size) => {
    dataset.size = size;
  });
  return dataset;
}

// Content-Length is one of the headers a cross-origin response always
// exposes, unlike the Content-Range of the reads themselves (Decision 4). A
// host that refuses HEAD leaves the size unknown, and the counter shows what
// was read alone.
async function fileSize(url) {
  try {
    const response = await fetch(url, { method: 'HEAD' });
    const bytes = Number(response.headers.get('content-length'));
    if (!response.ok || !(bytes > 0)) return undefined;
    return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
  } catch {
    return undefined;
  }
}

// Google Maps 2D Satellite, in the account the deploy token belongs to.
const ION_IMAGERY_ASSET_ID = 3830182;

// Written into the page at deploy time (.github/workflows/pages.yml). Assigned
// only when it is there: an empty string would replace the token Cesium ships
// with, which is what an ion-less local run falls back on.
const ionToken = globalThis.CESIUM_ION_TOKEN;
if (ionToken) Cesium.Ion.defaultAccessToken = ionToken;

// CesiumWidget rather than Viewer: the globe with none of the timeline, clock,
// base layer picker, geocoder or info box a Viewer brings, and so none of the
// options it would take to switch each of them off. Credits still render, which
// is what keeps the imagery's attribution intact.
const widget = new Cesium.CesiumWidget('globe', {
  // Added by useBaseLayer below, so that a failing one can be swapped out.
  baseLayer: false,
  // Cesium's own asset, so the Google quota below does not reach it.
  terrain: Cesium.Terrain.fromWorldTerrain(),
});

// A credit shown on screen sits in the bar beside the imagery's; without
// `true` it would hide in the popover that bar opens.
widget.creditDisplay.addStaticCredit(new Cesium.Credit(dataset.credit, true));

// The globe's imagery, best first. Google's tiles reach the page through ion,
// which fetches them from Google under its own key, and when that key's daily
// quota runs out every tile comes back 429 and the globe is bare blue
// (2026-11-03: "2D Tiles requests per day", the same on Cesium 1.146 and
// 1.147). Bing also comes through ion, but not through Google's quota. Natural
// Earth II ships inside Cesium, so no account or quota stands between it and
// the page: blurry up close, never blank.
const BASE_LAYERS = [
  () =>
    Cesium.ImageryLayer.fromProviderAsync(
      Cesium.IonImageryProvider.fromAssetId(ION_IMAGERY_ASSET_ID),
    ),
  () => Cesium.ImageryLayer.fromWorldImagery(),
  () =>
    Cesium.ImageryLayer.fromProviderAsync(
      Cesium.TileMapServiceImageryProvider.fromUrl(
        Cesium.buildModuleUrl('Assets/Textures/NaturalEarthII'),
      ),
    ),
];

// One failure moves to the next layer: the provider not being created (no
// token, ion unreachable) or any one of its tiles failing to load. A spent
// quota fails every tile after the first, and a globe full of holes reads
// worse than a plainer one that is whole. The warning stays because on
// screen a fallback looks like nothing went wrong.
function useBaseLayer(index) {
  const layer = BASE_LAYERS[index]();
  widget.imageryLayers.add(layer);
  if (index === BASE_LAYERS.length - 1) return;

  let failed = false;
  const fallBack = (error) => {
    // Tiles already in flight keep failing after the first one does.
    if (failed) return;
    failed = true;
    console.warn('Base imagery failed; trying the next one.', error);
    widget.imageryLayers.remove(layer);
    useBaseLayer(index + 1);
  };
  layer.errorEvent.addEventListener(fallBack);
  layer.readyEvent.addEventListener((provider) => {
    provider.errorEvent.addEventListener(fallBack);
  });
}
useBaseLayer(0);

const out = document.getElementById('stats');

// Held outside the block so a failure after the counter starts can silence it.
// Without that, the catch below writes the error and the very next frame paints
// the counter back over it.
let stopCounting;

try {
  const provider = await COPCTilesetProvider.fromUrl(dataset.url, {
    geoidHeight: dataset.geoidHeight,
  });
  widget.scene.primitives.add(provider);

  const tileset = provider.tileset;

  // Point shading, which Cesium leaves off: without it every point is one
  // pixel, trees read as flat smudges and the ground stripes. Measured on Autzen
  // (2026-10-15, same tiles and camera, only these settings changed),
  // attenuation capped at 2 px read closest to Potree. The cap matters more
  // than the switch. Cesium sizes an attenuated point by its own tile's
  // geometric error, and under ADD refinement (Decision 6) the coarse
  // ancestors' points stay on screen at full size, so Cesium's default cap of
  // 5 px turns them into blocks.
  //
  // Eye-dome lighting starts off, and has to be said: Cesium turns it on with
  // attenuation unless told otherwise. It is not lighting. It darkens each
  // pixel by how far it sits behind its neighbours, so every depth jump gets a
  // dark outline, the gaps between points up close included, and over Autzen's
  // photographic RGB, which already carries the sun's shading, that
  // reads as drawn-on edges. The panel's switch turns it on; it helps most in
  // the elevation, intensity and classification colours, which have no
  // shading of their own. These are tileset settings, not library ones: the
  // panel's size slider and EDL switch write the same fields.
  tileset.pointCloudShading.attenuation = true;
  tileset.pointCloudShading.maximumAttenuation = 2;
  tileset.pointCloudShading.eyeDomeLighting = false;

  // Nothing below is a feature of this library either. The worker writes
  // Classification and Intensity into the PNTS batch table (Decision 6), and
  // that is the whole reason Cesium's own style language can address them —
  // these expressions compile into the point cloud shader exactly as they
  // would on any other 3D Tiles content, so switching never re-requests or
  // re-decodes a tile.
  //
  // The class conditions are ASPRS codes, the classification's meaning rather
  // than either file's. Counted over Autzen's root node: 5 high vegetation
  // 47.5%, 2 ground 39.4%, 9 water 5.0%, 0 never-classified 3.6%, 6 building
  // 2.7%, and a tail of user-defined codes at or above 64. Over Montréal's
  // first nine nodes: 2 ground 34%, 5 high vegetation 24%, 1 unclassified 16%,
  // 6 building 11%, user-defined 28 10%, then 4 and 7 at 2% each. The
  // trailing `true` catches the rest, so no point goes uncoloured.
  //
  // Intensity is a 16-bit field whose spread belongs to the sensor, not the
  // format, so each dataset names where its ramp saturates, near its 95th
  // percentile. The square root lifts the dark majority off black.
  //
  // Elevation has no attribute of its own: positions reach the shader as
  // ECEF, so height is computed there as the distance to the ellipsoid along
  // the line to the Earth's centre, |P| · (1 − 1/|P/radii|), the formula of
  // the library's own ramp for files without colour. A dot product with the
  // "up" of the dataset's centre would do over Autzen, but Montréal is 40 km
  // across, and a tangent plane is 49 m off at 25 km. The ramp runs from blue
  // to red over the dataset's `zRange`, or else the root tile's region
  // heights, which are the header's Z range (Decision 6).
  const { x: equatorial, z: polar } = Cesium.Ellipsoid.WGS84.radii;
  const height =
    'length(${POSITION_ABSOLUTE}) * (1.0 - 1.0 / length(${POSITION_ABSOLUTE} * ' +
    `vec3(${1 / equatorial}, ${1 / equatorial}, ${1 / polar})))`;
  const { minimumHeight, maximumHeight } = tileset.root.boundingVolume;
  const [low, high] = dataset.zRange?.map((z) => z + dataset.geoidHeight) ?? [
    minimumHeight,
    maximumHeight,
  ];
  const elevation = `clamp((${height} - ${low}) / ${high - low}, 0.0, 1.0)`;
  const intensity = `255.0 * sqrt(clamp(\${Intensity} / ${dataset.intensityCeiling}.0, 0.0, 1.0))`;

  const COLOURS = {
    rgb: undefined,
    byClass: {
      conditions: [
        ['${Classification} === 2', 'color("#a8794f")'],
        ['${Classification} >= 3 && ${Classification} <= 5', 'color("#3f9142")'],
        ['${Classification} === 6', 'color("#cf6a55")'],
        ['${Classification} === 9', 'color("#3b7dd8")'],
        ['true', 'color("#9aa0a6")'],
      ],
    },
    intensity: `rgb(${intensity}, ${intensity}, ${intensity})`,
    elevation: `hsl(0.66 * (1.0 - ${elevation}), 0.9, 0.5)`,
  };
  const SHOW = {
    all: undefined,
    ground: '${Classification} === 2',
    noVegetation: '${Classification} < 3 || ${Classification} > 5',
  };

  // One style from both choices, rebuilt on every change: Cesium3DTileStyle
  // takes colour and show together, and a style is cheap next to the shader
  // recompile Cesium does for it anyway.
  const panel = document.getElementById('panel');
  const choice = (name) => panel.querySelector(`input[name="${name}"]:checked`).value;
  let ownStyle;
  const restyle = () => {
    const color = COLOURS[choice('colour')];
    const show = SHOW[choice('show')];
    ownStyle = color || show ? new Cesium.Cesium3DTileStyle({ color, show }) : undefined;
    tileset.style = ownStyle;
    tileset.pointCloudShading.eyeDomeLighting = panel.querySelector('#edl').checked;
    tileset.pointCloudShading.maximumAttenuation = Number(panel.querySelector('#size').value);
  };
  if (ownUrl) {
    const current = document.createElement('a');
    current.textContent = dataset.name;
    current.setAttribute('aria-current', 'page');
    panel.querySelector('#data').append(current);
  } else {
    panel.querySelector(`#data a[data-name="${dataName}"]`).setAttribute('aria-current', 'page');
  }
  // A file without colour fields has nothing for "RGB" to show, so it starts
  // on classification. Styled before its first tile arrives, it also keeps
  // the library from giving it the height ramp it gives such files.
  if (!dataset.hasColour) {
    const rgb = panel.querySelector('input[value="rgb"]');
    rgb.closest('label').hidden = true;
    panel.querySelector('input[value="byClass"]').checked = true;
  }
  // A file opened by `?url=` starts on "RGB", that is unstyled, and if it has
  // no colour the library gives it the height ramp with its root tile. The
  // demo learns that from a style it did not write. From then on "RGB" would
  // only clear the ramp and leave Cesium's flat grey, so it goes, and
  // "Elevation" takes over the library's ramp, which spans the root tile's
  // 1st to 99th percentile rather than a header Z range that outliers can
  // stretch.
  if (ownUrl) {
    const stopWatching = tileset.tileLoad.addEventListener(() => {
      if (tileset.style === ownStyle) return;
      stopWatching();
      COLOURS.elevation = tileset.style.style.color;
      panel.querySelector('input[value="rgb"]').closest('label').hidden = true;
      panel.querySelector('input[value="elevation"]').checked = true;
      restyle();
    });
  }
  restyle();
  panel.hidden = false;
  panel.addEventListener('input', restyle);

  // The reading this page exists to show, refreshed on `postRender` rather than
  // on a timer: that event means Cesium has just finished a frame, which is
  // also when it has just finished asking for tiles, so the number is as fresh
  // as the picture beside it. Written only when it changes — the counts hold
  // still for long stretches whenever the camera does.
  let last;
  stopCounting = widget.scene.postRender.addEventListener(() => {
    const { requests, bytesRequested } = provider.stats().range;
    const read = (bytesRequested / 1e6).toFixed(1);
    const text = `${requests} range requests\n${read} MB read` + (dataset.size ? ` of ${dataset.size}` : '');
    if (text === last) return;
    last = text;
    out.textContent = text;
  });

  const { view } = dataset;
  if (view) {
    widget.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(view.longitude, view.latitude, view.height),
      orientation: {
        heading: Cesium.Math.toRadians(view.heading),
        pitch: Cesium.Math.toRadians(view.pitch),
      },
    });
  } else {
    widget.camera.flyToBoundingSphere(provider.tileset.boundingSphere, {
      offset: new Cesium.HeadingPitchRange(Cesium.Math.toRadians(30), Cesium.Math.toRadians(-32), 0),
    });
  }
} catch (error) {
  stopCounting?.();
  // Verbatim. Every failure this library raises is a typed error whose message
  // names the fix — a file on a datum it cannot place prints the `crs` call to
  // paste, a server that hides Content-Range prints the header to add.
  // Rewriting them here would throw that away.
  out.textContent = error instanceof Error ? error.message : String(error);
  out.className = 'error';
}
