# Fixed-gear / bullhorn reference gate — THE LAST RECORD

This is the project-specific reference and QC contract for any frame in which C01 rides, holds, parks or walks the user's fixed-gear bicycle. It supplements the camera continuity checklist; it does not replace per-shot composition, axis, movement or music-conform review.

## Source hierarchy

1. `references/photo/fixedgear-bike.jpeg` is the only authority for the exact current bike configuration. Preserve its black frame, pale mint bullhorn tape, short forward bars with upward-curved ends, deep-section front carbon wheel with DURA ACE graphics, thin tan-wall rear wheel, silver bottle cage, single chainring and fixed cog. Do not import components from secondary photos.
2. `references/photo/crops/fixedgear-bike-bullhorn-cockpit-detail.jpeg` is an exact pixel crop from that same source, 480×360, SHA-256 `d1f5da4578444522b85ca91d8849053765f832b2cc0c2e33e4c6cff878a671d3`. It isolates the handlebar, tape, stem and head tube without resampling or retouching. Use it as a component reference alongside the full-bike source; it is not a replacement for the full source.
3. `references/photo/fixedgear-bike-1.jpg`, `fixedgear-bike-2.jpg` and the dated supplementary photos are silhouette/angle references only. Their bars, tape, wheels and drivetrain do not override the main photo.

## Before a riding generation

- Confirm the shot has one rider and one bicycle; identify the shot's real night photo plate separately from the bicycle source.
- Attach the actual photograph(s) to the declared reference slots. A prompt that says `<Picture N>` without an attached image is invalid. Verify the immutable snapshot lists the full-bike source and, when the handlebars are visible, the cockpit crop as separate prop inputs.
- Name the bar shape visually: a short straight center section at the stem, forward-projecting horns that curve upward at their tips, pale mint tape; no downward loop/drop section, flat bar, brake hoods or added controls.
- Describe hand placement for the shot's angle. Both hands must visibly wrap the taped bar at plausible positions, wrists neutral and elbows relaxed; do not accept hands merely resting on the bar. Do not force a single grip location if the selected angle or action makes it physically implausible.
- Choose a camera side/height where the cockpit silhouette is not hidden behind the rider's hands, head tube or front wheel. Do not use shallow depth of field to blur the defining bar shape.

## QC gate

Inspect the full-resolution still and a tight crop of the cockpit. For motion, inspect head, middle, action peak and tail, plus a temporal contact sheet. Reject if any frame changes the bar type, bends or adds/removes a horn, loses the mint wrap, puts fingers through the bar, shifts the hand contact unnaturally, adds a second cyclist/bike, adds a derailleur/freewheel, swaps the front and rear wheel identities, or changes the real photo plate's architecture. A nice face, atmosphere or successful schema check cannot compensate for these defects. If the detail is too small to verify, redesign the coverage as a dedicated cockpit insert instead of calling it correct.

## Cut continuity

Across adjacent ride shots, record screen vector, camera side, hand contact, pedal/crank phase and wheel identity. Use the exact crop as an identity/geometry anchor, not as a camera-composition reference. Split complex steering, braking, dismounting and parking into separate simple action chains; never ask one take to solve all of them.
