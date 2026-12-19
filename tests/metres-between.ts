/** Metres between two nearby WGS 84 positions — exact enough to tell 1.35 m from a misplacement. */
export function metresBetween(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const radius = 6378137;
  const toRadians = Math.PI / 180;
  let dLon = lon1 - lon2;
  if (dLon > 180) dLon -= 360;
  if (dLon < -180) dLon += 360;
  const east = dLon * toRadians * radius * Math.cos(lat2 * toRadians);
  const north = (lat1 - lat2) * toRadians * radius;
  return Math.hypot(east, north);
}
