// Small inline icons for Card Home's tools and doors. One stroke weight, one
// grid (20 units, 1.6 stroke), drawn here instead of pulled from a library so
// the Card page does not grow a dependency for six shapes. Every icon is
// decorative on its own: the button that wears it carries the aria-label and
// the title tooltip, so a screen reader hears the name once.
function Icon({ children, size = 18, ...rest }) {
  return (
    <svg
      className="lw-icon"
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

/** Recovery: a ring buoy. */
export function IconRecovery(props) {
  return (
    <Icon {...props}>
      <circle cx="10" cy="10" r="7" />
      <circle cx="10" cy="10" r="2.8" />
      <path d="M5 5l2.9 2.9M12.1 12.1L15 15M15 5l-2.9 2.9M7.9 12.1L5 15" />
    </Icon>
  );
}

/** Hardware: a chip with pins. */
export function IconHardware(props) {
  return (
    <Icon {...props}>
      <rect x="5.5" y="5.5" width="9" height="9" rx="1.5" />
      <path d="M8.5 2.5v3M11.5 2.5v3M8.5 14.5v3M11.5 14.5v3M2.5 8.5h3M2.5 11.5h3M14.5 8.5h3M14.5 11.5h3" />
    </Icon>
  );
}

/** Support: a question mark in a circle. */
export function IconSupport(props) {
  return (
    <Icon {...props}>
      <circle cx="10" cy="10" r="7.2" />
      <path d="M7.9 8a2.2 2.2 0 1 1 3.1 2c-.7.4-1 .8-1 1.6" />
      <path d="M10 14.2v.1" />
    </Icon>
  );
}

/** Board Manager: a board with a socket row. */
export function IconBoard(props) {
  return (
    <Icon {...props}>
      <rect x="2.8" y="4.5" width="14.4" height="11" rx="1.6" />
      <path d="M6 8h2.5M6 12h8M11.5 8H14" />
    </Icon>
  );
}

/** Layout: a placement grid. */
export function IconLayout(props) {
  return (
    <Icon {...props}>
      <rect x="3" y="3" width="14" height="14" rx="1.8" />
      <path d="M3 8.5h14M8.5 8.5V17" />
    </Icon>
  );
}

/** A disclosure chevron pointing right. */
export function IconChevron(props) {
  return (
    <Icon size={14} {...props}>
      <path d="M7.5 4.5L13 10l-5.5 5.5" />
    </Icon>
  );
}
