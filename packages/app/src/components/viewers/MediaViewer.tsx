import { useState } from "react";
import { FileAudio, FileVideo } from "lucide-react";
import { ViewerHeader } from "./ViewerHeader";
import UnsupportedFileViewer from "./UnsupportedFileViewer";

/**
 * Audio / video from an `asset:` URL. The asset protocol answers Range
 * requests, so playback streams and seeking works without reading the file
 * into memory — which is also why media has no size cap.
 */
export default function MediaViewer({
  kind,
  src,
  filename,
  filePath,
}: {
  kind: "video" | "audio";
  src: string;
  filename: string;
  filePath: string;
}) {
  // A codec the webview cannot decode (e.g. HEVC on some Windows machines)
  // errors here; say so instead of showing a dead player.
  const [failed, setFailed] = useState(false);
  if (failed) return <UnsupportedFileViewer filename={filename} filePath={filePath} />;

  return (
    <div className="flex flex-col h-full" data-testid="media-viewer">
      <ViewerHeader icon={kind === "video" ? FileVideo : FileAudio} filePath={filePath} />
      <div className="flex-1 min-h-0 flex items-center justify-center bg-muted/20 p-4">
        {kind === "video" ? (
          <video
            key={src}
            src={src}
            controls
            playsInline
            preload="metadata"
            className="max-w-full max-h-full rounded shadow-md bg-black"
            onError={() => setFailed(true)}
          />
        ) : (
          <div className="flex flex-col items-center gap-4 w-full max-w-md">
            <FileAudio className="h-16 w-16 text-muted-foreground/50" />
            <p className="text-sm text-foreground truncate max-w-full">{filename}</p>
            <audio
              key={src}
              src={src}
              controls
              preload="metadata"
              className="w-full"
              onError={() => setFailed(true)}
            />
          </div>
        )}
      </div>
    </div>
  );
}
