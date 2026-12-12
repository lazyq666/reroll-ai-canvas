# Component ownership and control density

Import the owning module at each HTML or JavaScript entry that creates its tags.
`core.js` contains shared primitives, not business panels. A lazy caller imports
its owner before using the component API; declarations in a different page do
not satisfy that dependency. The per-entry registration inventory includes
runtime templates, inline server pages, dynamic imports and image-edit field
registrations. Catalog-only owners remain available to real previews.

`ic-button`, `ic-icon-button`, `ic-number-input`, `ic-segmented-control` and
`ic-toolbar` accept `density="compact"` or `density="normal"`. The matching
`density` property reflects to the attribute, including configuration before
upgrade. An absent value inherits the surrounding control context. `normal`
returns to the configured page density; it does not hardcode the medium preset.
`ic-image-edit-dock` defaults to compact and passes that context to its controls.

Compact density uses a 32px control height, 8px action/composite padding, 4px
gaps and 12px control text. Number inputs retain their native text inset. A segmented control keeps its existing size-dependent text
(default page text, including 14px in the normal page density), while its
compact spacing is reduced. Without an explicit compact density, `size` retains the existing per-component
size contract. Density does not change values, focus, keyboard events or hit
area semantics. Do not rebind global `--ui-*` tokens to resize one control.
The `--ic-control-*` properties are private shared implementation details, not
an arbitrary styling API.

The pinned Web Awesome engine styles are layered below component-owned button
styles. Button-group children retain independent rounded corners. A component's
public parts remain available for narrow existing integrations; native disabled
inheritance and the project's invalid, toggle and reduced-motion states apply
without engine-specific `!important` overrides.
