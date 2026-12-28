import JSZip from 'jszip';
import SpotifyListen from '@/models/SpotifyListen';

export type SpotifyJsonParser = (json: string) => {
  listens: SpotifyListen[];
  skippedRows: number;
  placeholderRows: number;
};

export type SpotifyFileError = (
  fileName: string,
  stage: 'extract' | 'parse',
  error: unknown,
) => void;

export interface ParsedSpotifyHistory {
  listens: SpotifyListen[];
  skippedRows: number;
  placeholderRows: number;
  historyFiles: string[];
  failedFiles: string[];
}

export interface ZipContents {
  historyFiles: string[];
  progressFile: { name: string; baseName: string } | null;
  isAccountData: boolean;
  fileCount: number;
}

/**
 * Classifies ZIP entries by basename. macOS AppleDouble sidecars begin with
 * `._` and must never be treated as Spotify history files.
 */
export function classifyZip(zip: JSZip): ZipContents {
  const entries = Object.keys(zip.files)
    .filter((name) => !zip.files[name].dir)
    .map((name) => ({ name, baseName: name.split('/').pop() || name }));

  return {
    historyFiles: entries
      .filter(({ baseName }) => /^Streaming_History_Audio_.*\.json$/.test(baseName))
      .map(({ name }) => name),
    progressFile: entries.find(({ baseName }) => /^scrobblify-progress.*\.json$/i.test(baseName)) || null,
    isAccountData: entries.some(({ baseName }) => /^StreamingHistory_?(music|podcast)?_?\d*\.json$/i.test(baseName)),
    fileCount: entries.filter(({ baseName }) => !baseName.startsWith('._')).length,
  };
}

/** Reads every matching history file, salvaging the files and rows that survive. */
export async function parseSpotifyHistory(
  zip: JSZip,
  parseJson: SpotifyJsonParser,
  onFileError?: SpotifyFileError,
): Promise<ParsedSpotifyHistory> {
  const { historyFiles } = classifyZip(zip);
  const listens: SpotifyListen[] = [];
  const failedFiles: string[] = [];
  let skippedRows = 0;
  let placeholderRows = 0;

  for (const name of historyFiles) {
    const shortName = name.split('/').pop() || name;
    const { [name]: file } = zip.files;
    let json: string;
    try {
      json = await file.async('string');
    } catch (error) {
      failedFiles.push(shortName);
      if (onFileError) { onFileError(shortName, 'extract', error); }
      continue;
    }

    try {
      const parsed = parseJson(json);
      for (const listen of parsed.listens) {
        listens.push(listen);
      }
      skippedRows += parsed.skippedRows;
      placeholderRows += parsed.placeholderRows;
    } catch (error) {
      failedFiles.push(shortName);
      if (onFileError) { onFileError(shortName, 'parse', error); }
    }
  }

  listens.sort((a, b) => a.listenDate.getTime() - b.listenDate.getTime());
  return {
    listens, skippedRows, placeholderRows, historyFiles, failedFiles,
  };
}
