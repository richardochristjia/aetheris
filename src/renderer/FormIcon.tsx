const paths = {
  task: "M20 12a8 8 0 1 1-8-8 M19 2v6m-3-3h6M10 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0",
  refresh: "M21 4v6h-6M3 20v-6h6M4 9a8 8 0 0 1 15-2l2 3M3 14l2 3a8 8 0 0 0 15-2",
  appearance: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 3v18M15 7v10M18 10v4",
  panels: "M3 4h18v16H3zM9 4v16M16 4v16",
  repositories: "M3 5h7l2 3h9v12H3z",
  close: "M6 6l12 12M18 6 6 18",
  plus: "M5 12h14M12 5v14",
  chevronLeft: "M15.5 5 8.5 12l7 7",
};

export function FormIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
