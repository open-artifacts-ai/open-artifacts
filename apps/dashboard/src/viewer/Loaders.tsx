import "./loaders.css";

export function ArtifactLoader() {
  return (
    <div
      className="oa-artifact-loader"
      role="status"
      aria-label="Loading artifact"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 48 48"
        fill="none"
        stroke="currentColor"
        strokeWidth="4"
      >
        <circle cx="24" cy="24" r="21" opacity=".16" />
        <circle
          cx="24"
          cy="24"
          r="21"
          strokeDasharray="42 90"
          strokeLinecap="round"
          transform="rotate(-105 24 24)"
        />
      </svg>
    </div>
  );
}

function Post({ name, lines }: { name: number; lines: number[] }) {
  return (
    <>
      <div className="author">
        <i />
        <i style={{ width: `${name}%` }} />
        <i />
      </div>
      <div className="body">
        {lines.map((width) => (
          <i key={width} style={{ width: `${width}%` }} />
        ))}
      </div>
    </>
  );
}

export function CommentsSkeleton() {
  return (
    <div
      className="oa-comments-skeleton"
      role="status"
      aria-label="Loading comments"
    >
      <div className="thread" aria-hidden="true">
        <i className="context" style={{ width: "27%" }} />
        <Post name={34} lines={[93, 66]} />
      </div>
      <div className="thread" aria-hidden="true">
        <i className="context" style={{ width: "38%" }} />
        <Post name={25} lines={[82]} />
        <div className="reply">
          <Post name={30} lines={[91, 54]} />
        </div>
      </div>
      <div className="thread" aria-hidden="true">
        <i className="context" style={{ width: "22%" }} />
        <Post name={39} lines={[99, 87, 48]} />
      </div>
    </div>
  );
}
