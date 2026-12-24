export function supportsReservation(deployment: { seeded: boolean; kind: string }) {
  return !deployment.seeded && deployment.kind !== 'broker';
}

// The server validates spareBelowPercent even when lending is off. Never send a
// hidden draft (e.g. an empty input after switching back to exclusive access).
export function reservationFields(
  supported: boolean, member: string, exclusive: boolean, threshold: string, savedThreshold = 80,
) {
  const reservedFor = supported && member ? member : null;
  const lending = !!reservedFor && !exclusive;
  const savedValid = Number.isInteger(savedThreshold) && savedThreshold >= 10 && savedThreshold <= 100;
  return {
    reservedFor,
    reservedExclusive: !lending,
    spareBelowPercent: lending ? Number(threshold) : savedValid ? savedThreshold : 80,
  };
}
