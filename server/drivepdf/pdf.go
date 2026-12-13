package drivepdf

import (
	"bytes"
	"compress/zlib"
	"fmt"
	"html"
	"io"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	// streamPattern finds "stream" followed by newline, then content, then "endstream"
	// Uses bytes.Index for speed, no regex backtracking on binary data
	streamStartBytes = []byte("stream")
	streamEndBytes   = []byte("endstream")

	// Tj pattern: \( ( ... ) \) Tj - handles escaped parens and backslashes
	reTj = regexp.MustCompile(`\(((?:\\.|[^\\\)])*)\)\s*Tj`)

	// TJ pattern: \[ ( ... ) \] TJ - handles escaped parens and backslashes
	reTJ = regexp.MustCompile(`\[((?:\\.|[^\\\]]*)*)\]\s*TJ`)

	// Element pattern for TJ arrays: \( ( ... ) \)
	reElem = regexp.MustCompile(`\(((?:\\.|[^\\\)])*)\)`)

	// normalizeUTF8 regexes
	reCRLF     = regexp.MustCompile(`\r\n?`)
	reSpaces   = regexp.MustCompile(`[ \t]+`)
	reNewlines = regexp.MustCompile(`\n{3,}`)
)

// Problem represents a worksheet problem.
type Problem struct {
	Number int    `json:"number,omitempty"`
	Prompt string `json:"prompt"`
	Hint   string `json:"hint,omitempty"`
	Answer string `json:"answer,omitempty"`
	Points int    `json:"points,omitempty"`
}

// SanitizeFilename creates a safe ASCII/alphanumeric slug with hyphens/underscores.
func SanitizeFilename(name, ext string) string {
	// Replace non-ASCII and control chars
	var b strings.Builder
	for _, r := range name {
		if r >= 32 && r <= 126 {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
				b.WriteRune(r)
			} else {
				b.WriteRune('-')
			}
		} else {
			// Control chars and non-ASCII -> hyphen
			b.WriteRune('-')
		}
	}

	// Collapse multiple hyphens
	slug := regexp.MustCompile(`-+`).ReplaceAllString(b.String(), "-")

	// Strip leading/trailing hyphens and dots
	slug = strings.Trim(slug, "-.")

	// Remove path traversal sequences
	slug = strings.ReplaceAll(slug, "..", "")
	slug = strings.ReplaceAll(slug, "/", "")
	slug = strings.ReplaceAll(slug, "\\", "")

	// Limit stem to 100 chars
	if len(slug) > 100 {
		slug = slug[:100]
	}
	slug = strings.TrimRight(slug, "-.")

	// Clean extension
	ext = strings.TrimPrefix(ext, ".")
	ext = regexp.MustCompile(`[^a-zA-Z0-9]`).ReplaceAllString(ext, "")

	if ext != "" {
		return slug + "." + ext
	}
	return slug
}

// transliterate replaces common math/punctuation symbols with ASCII equivalents.
func transliterate(s string) string {
	replacements := map[rune]string{
		'≤': "<=",
		'≥': ">=",
		'≠': "!=",
		'±': "+/-",
		'×': "*",
		'÷': "/",
		'π': "pi",
		'θ': "theta",
		'→': "->",
		'−': "-",
		'–': "-",
		'—': "--",
		'•': "*",
		'“': "\"",
		'”': "\"",
		'’': "'",
		'…': "...",
	}
	var b strings.Builder
	for _, r := range s {
		if repl, ok := replacements[r]; ok {
			b.WriteString(repl)
		} else if r <= 127 {
			b.WriteRune(r)
		} else {
			b.WriteRune('?')
		}
	}
	return b.String()
}

// escapePDFString escapes a string for PDF literal string syntax (parentheses and backslashes).
func escapePDFString(s string) string {
	s = transliterate(s)
	s = strings.ReplaceAll(s, "\\", "\\\\")
	s = strings.ReplaceAll(s, "(", "\\(")
	s = strings.ReplaceAll(s, ")", "\\)")
	return s
}

// pdfWriter builds a PDF document in memory.
type pdfWriter struct {
	buf        *bytes.Buffer
	objects    []pdfObject
	pageCount  int
	pages      [][]byte // completed per-page content streams, in order
	yPos       float64
	pageHeight float64
	margin     float64
	fontSize   float64
	lineHeight float64
}

type pdfObject struct {
	id     int
	data   []byte
	offset int
}

func newPDFWriter() *pdfWriter {
	return &pdfWriter{
		buf:        new(bytes.Buffer),
		objects:    make([]pdfObject, 0),
		pageCount:  0,
		yPos:       0,
		pageHeight: 792, // Letter height in points
		margin:     72,  // 1 inch margin
		fontSize:   11,
		lineHeight: 14,
	}
}

func (w *pdfWriter) startPage() {
	// Flush the previous page's content stream so every page gets its
	// own buffer (the first call flushes nothing / an empty buffer).
	if w.pageCount > 0 {
		cp := make([]byte, w.buf.Len())
		copy(cp, w.buf.Bytes())
		w.pages = append(w.pages, cp)
		w.buf.Reset()
	}
	w.pageCount++
	w.yPos = w.pageHeight - w.margin
}

func (w *pdfWriter) checkPageBreak(needed float64) {
	if w.yPos-needed < w.margin {
		w.startPage()
	}
}

func (w *pdfWriter) writeText(x, y float64, text string, bold bool) {
	// BT ... ET text block
	cmd := fmt.Sprintf("BT %.2f %.2f Td (%s) Tj ET\n", x, y, escapePDFString(text))
	w.buf.WriteString(cmd)
}

func (w *pdfWriter) writeWrappedText(x float64, text string, maxWidth float64, bold bool) {
	// Simple word wrapping
	words := strings.Fields(text)
	if len(words) == 0 {
		return
	}

	line := words[0]
	for _, word := range words[1:] {
		testLine := line + " " + word
		// Approximate width: fontSize * 0.6 * len
		if float64(len(testLine))*w.fontSize*0.6 > maxWidth {
			w.writeText(x, w.yPos, line, bold)
			w.yPos -= w.lineHeight
			w.checkPageBreak(w.lineHeight)
			line = word
		} else {
			line = testLine
		}
	}
	if line != "" {
		w.writeText(x, w.yPos, line, bold)
		w.yPos -= w.lineHeight
	}
}

func (w *pdfWriter) drawLine(x1, y1, x2, y2 float64) {
	cmd := fmt.Sprintf("%.2f %.2f m %.2f %.2f l S\n", x1, y1, x2, y2)
	w.buf.WriteString(cmd)
}

func (w *pdfWriter) drawRect(x, y, width, height float64) {
	cmd := fmt.Sprintf("%.2f %.2f %.2f %.2f re S\n", x, y, width, height)
	w.buf.WriteString(cmd)
}

func (w *pdfWriter) addObject(data []byte) int {
	id := len(w.objects) + 1
	w.objects = append(w.objects, pdfObject{
		id:     id,
		data:   data,
		offset: w.buf.Len(),
	})
	w.buf.Write(data)
	return id
}

func (w *pdfWriter) finalize() []byte {
	// Build xref table
	xrefOffset := w.buf.Len()

	// Write xref
	w.buf.WriteString("xref\n")
	w.buf.WriteString(fmt.Sprintf("0 %d\n", len(w.objects)+1))
	w.buf.WriteString("0000000000 65535 f \n")
	for _, obj := range w.objects {
		w.buf.WriteString(fmt.Sprintf("%010d 00000 n \n", obj.offset))
	}

	// Write trailer
	w.buf.WriteString("trailer\n")
	w.buf.WriteString(fmt.Sprintf("<< /Size %d /Root 1 0 R >>\n", len(w.objects)+1))
	w.buf.WriteString("startxref\n")
	w.buf.WriteString(fmt.Sprintf("%d\n", xrefOffset))
	w.buf.WriteString("%%EOF\n")

	return w.buf.Bytes()
}

// RenderMarkdown renders a worksheet as Markdown.
func RenderMarkdown(title, course, subtitle, content string, problems []Problem) string {
	var b strings.Builder

	b.WriteString(fmt.Sprintf("# %s\n\n", title))
	if course != "" {
		b.WriteString(fmt.Sprintf("**Course:** %s  \n", course))
	}
	if subtitle != "" {
		b.WriteString(fmt.Sprintf("**%s**  \n\n", subtitle))
	}
	if content != "" {
		b.WriteString(fmt.Sprintf("%s\n\n", content))
	}

	if len(problems) > 0 {
		b.WriteString("## Problems\n\n")
		for i, p := range problems {
			num := p.Number
			if num == 0 {
				num = i + 1
			}
			b.WriteString(fmt.Sprintf("### Problem %d\n\n", num))
			b.WriteString(fmt.Sprintf("%s\n\n", p.Prompt))
			if p.Hint != "" {
				b.WriteString(fmt.Sprintf("> **Hint:** %s\n\n", p.Hint))
			}
			if p.Points > 0 {
				b.WriteString(fmt.Sprintf("> **Points:** %d\n\n", p.Points))
			}
			b.WriteString("---\n\n")
		}
	}

	return b.String()
}

// RenderHTML renders a worksheet as printable HTML.
func RenderHTML(title, course, subtitle, content string, problems []Problem) string {
	escape := html.EscapeString

	var b strings.Builder
	b.WriteString(`<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>`)
	b.WriteString(escape(title))
	b.WriteString(`</title>
<style>
@page { size: letter; margin: 1in; }
@media print {
  body { margin: 0; padding: 0; }
  .page-break { page-break-after: always; }
  .no-print { display: none; }
}
body { font-family: Helvetica, Arial, sans-serif; font-size: 11pt; line-height: 1.4; color: #333; max-width: 6.5in; margin: 0 auto; padding: 1in; }
.header-banner { background: #2c3e50; color: white; padding: 20px; margin: -1in -1in 30px -1in; border-radius: 0 0 8px 8px; }
.header-banner h1 { margin: 0; font-size: 24pt; font-weight: bold; }
.header-banner .course { font-size: 12pt; opacity: 0.9; margin-top: 4px; }
.header-banner .subtitle { font-size: 11pt; font-style: italic; opacity: 0.8; margin-top: 4px; }
.content { margin-bottom: 30px; white-space: pre-wrap; }
.problem { margin-bottom: 30px; padding-bottom: 20px; border-bottom: 1px solid #ddd; }
.problem:last-of-type { border-bottom: none; }
.problem-header { font-weight: bold; font-size: 13pt; margin-bottom: 8px; color: #2c3e50; }
.problem-prompt { margin-bottom: 12px; }
.problem-hint { background: #fff3cd; border-left: 4px solid #ffc107; padding: 8px 12px; margin: 12px 0; font-style: italic; }
.problem-points { color: #6c757d; font-size: 10pt; }
.workspace { margin-top: 20px; }
.workspace-line { border-bottom: 1px solid #ccc; height: 24px; margin: 4px 0; }
.answer-key { margin-top: 40px; padding-top: 20px; border-top: 2px solid #2c3e50; }
.answer-key h2 { color: #2c3e50; }
.answer-item { margin-bottom: 16px; }
.answer-item .number { font-weight: bold; color: #2c3e50; }
.answer-item .answer { margin-top: 4px; }
</style>
</head>
<body>
<div class="header-banner">
  <h1>`)
	b.WriteString(escape(title))
	b.WriteString(`</h1>`)
	if course != "" {
		b.WriteString(`<div class="course">`)
		b.WriteString(escape(course))
		b.WriteString(`</div>`)
	}
	if subtitle != "" {
		b.WriteString(`<div class="subtitle">`)
		b.WriteString(escape(subtitle))
		b.WriteString(`</div>`)
	}
	b.WriteString(`</div>`)

	if content != "" {
		b.WriteString(`<div class="content">`)
		b.WriteString(escape(content))
		b.WriteString(`</div>`)
	}

	if len(problems) > 0 {
		for i, p := range problems {
			num := p.Number
			if num == 0 {
				num = i + 1
			}
			b.WriteString(`<div class="problem">`)
			b.WriteString(`<div class="problem-header">Problem `)
			b.WriteString(fmt.Sprintf("%d", num))
			b.WriteString(`</div>`)
			b.WriteString(`<div class="problem-prompt">`)
			b.WriteString(escape(p.Prompt))
			b.WriteString(`</div>`)
			if p.Hint != "" {
				b.WriteString(`<div class="problem-hint"><strong>Hint:</strong> `)
				b.WriteString(escape(p.Hint))
				b.WriteString(`</div>`)
			}
			if p.Points > 0 {
				b.WriteString(`<div class="problem-points">Points: `)
				b.WriteString(fmt.Sprintf("%d", p.Points))
				b.WriteString(`</div>`)
			}
			b.WriteString(`<div class="workspace">`)
			for j := 0; j < 5; j++ {
				b.WriteString(`<div class="workspace-line"></div>`)
			}
			b.WriteString(`</div>`)
			b.WriteString(`</div>`)
		}
	}

	// Answer key
	hasAnswers := false
	for _, p := range problems {
		if p.Answer != "" {
			hasAnswers = true
			break
		}
	}
	if hasAnswers {
		b.WriteString(`<div class="answer-key">`)
		b.WriteString(`<h2>Answer Key</h2>`)
		for i, p := range problems {
			if p.Answer != "" {
				num := p.Number
				if num == 0 {
					num = i + 1
				}
				b.WriteString(`<div class="answer-item">`)
				b.WriteString(`<div class="number">Problem `)
				b.WriteString(fmt.Sprintf("%d", num))
				b.WriteString(`</div>`)
				b.WriteString(`<div class="answer">`)
				b.WriteString(escape(p.Answer))
				b.WriteString(`</div>`)
				b.WriteString(`</div>`)
			}
		}
		b.WriteString(`</div>`)
	}

	b.WriteString(`</body>
</html>`)

	return b.String()
}

// RenderPDF renders a worksheet as a PDF 1.4 document.
func RenderPDF(title, course, subtitle, content string, problems []Problem) []byte {
	w := newPDFWriter()

	// PDF structure objects
	// We'll build a minimal PDF with catalog, pages, and page objects

	// Start first page
	w.startPage()

	// Header banner
	bannerHeight := 100.0
	w.checkPageBreak(bannerHeight)

	// Draw banner background
	w.buf.WriteString(fmt.Sprintf("%.2f %.2f %.2f %.2f re f\n",
		0.0, w.pageHeight, w.pageHeight*1.3, -bannerHeight))

	// Title in banner
	w.writeText(w.margin, w.pageHeight-30, title, true)

	y := w.pageHeight - 55
	if course != "" {
		w.writeText(w.margin, y, course, false)
		y -= w.lineHeight
	}
	if subtitle != "" {
		w.writeText(w.margin, y, subtitle, false)
		y -= w.lineHeight
	}

	w.yPos = w.pageHeight - bannerHeight - 20

	// Content
	if content != "" {
		w.checkPageBreak(w.lineHeight * 3)
		w.writeWrappedText(w.margin, content, w.pageHeight*1.3-2*w.margin, false)
		w.yPos -= w.lineHeight
	}

	// Problems
	if len(problems) > 0 {
		for i, p := range problems {
			num := p.Number
			if num == 0 {
				num = i + 1
			}

			// Estimate space needed
			needed := w.lineHeight * 3 // header + prompt + workspace start
			w.checkPageBreak(needed)

			// Problem header
			w.writeText(w.margin, w.yPos, fmt.Sprintf("Problem %d", num), true)
			w.yPos -= w.lineHeight

			// Prompt (wrapped)
			w.writeWrappedText(w.margin, p.Prompt, w.pageHeight*1.3-2*w.margin, false)
			w.yPos -= w.lineHeight

			// Hint
			if p.Hint != "" {
				w.checkPageBreak(w.lineHeight * 2)
				w.writeText(w.margin, w.yPos, "Hint: ", true)
				w.writeWrappedText(w.margin+40, p.Hint, w.pageHeight*1.3-2*w.margin-40, false)
				w.yPos -= w.lineHeight
			}

			// Points
			if p.Points > 0 {
				w.writeText(w.margin, w.yPos, fmt.Sprintf("Points: %d", p.Points), false)
				w.yPos -= w.lineHeight
			}

			// Workspace lines
			w.checkPageBreak(w.lineHeight * 6)
			for j := 0; j < 5; j++ {
				w.drawLine(w.margin, w.yPos, w.pageHeight*1.3-w.margin, w.yPos)
				w.yPos -= w.lineHeight
			}
			w.yPos -= w.lineHeight // extra space between problems
		}
	}

	// Answer key
	hasAnswers := false
	for _, p := range problems {
		if p.Answer != "" {
			hasAnswers = true
			break
		}
	}
	if hasAnswers {
		w.checkPageBreak(w.lineHeight * 3)
		w.yPos -= w.lineHeight
		w.drawLine(w.margin, w.yPos, w.pageHeight*1.3-w.margin, w.yPos)
		w.yPos -= w.lineHeight * 2
		w.writeText(w.margin, w.yPos, "Answer Key", true)
		w.yPos -= w.lineHeight * 2

		for i, p := range problems {
			if p.Answer != "" {
				num := p.Number
				if num == 0 {
					num = i + 1
				}
				w.checkPageBreak(w.lineHeight * 2)
				w.writeText(w.margin, w.yPos, fmt.Sprintf("Problem %d:", num), true)
				w.yPos -= w.lineHeight
				w.writeWrappedText(w.margin+20, p.Answer, w.pageHeight*1.3-2*w.margin-20, false)
				w.yPos -= w.lineHeight
			}
		}
	}

	// Now we need to build proper PDF structure
	// For simplicity, we'll create a proper PDF with catalog, pages tree, and content streams

	return buildFinalPDF(w)
}

// buildFinalPDF constructs a proper PDF 1.4 from the writer's content.
func buildFinalPDF(w *pdfWriter) []byte {
	// Create a fresh buffer for the final PDF
	final := new(bytes.Buffer)

	// Write PDF header
	final.WriteString("%PDF-1.4\n")

	// We'll use a simpler approach: write objects directly with known offsets
	// Object 1: Catalog
	// Object 2: Pages
	// Object 3: Page 1
	// Object 4: Font
	// Object 5: Content stream for page 1
	// ... more pages as needed

	// For now, let's write a minimal valid PDF
	// This is a simplified single-page approach for the initial implementation

	// Since we need multi-page support, let's build a proper structure

	// Collect all page content streams: completed pages flushed by
	// startPage, plus the final in-progress page still in w.buf.
	pageContents := make([][]byte, 0, len(w.pages)+1)
	for _, p := range w.pages {
		pageContents = append(pageContents, p)
	}
	{
		cp := make([]byte, w.buf.Len())
		copy(cp, w.buf.Bytes())
		pageContents = append(pageContents, cp)
	}
	if len(pageContents) == 0 {
		pageContents = [][]byte{{}}
	}

	// Object IDs
	catalogID := 1
	pagesID := 2
	pageIDs := make([]int, len(pageContents))
	fontID := 3 + len(pageContents)
	contentIDs := make([]int, len(pageContents))

	for i := range pageContents {
		pageIDs[i] = 3 + i
		contentIDs[i] = 3 + len(pageContents) + 1 + i
	}

	// Write objects and track offsets
	offsets := make(map[int]int)

	writeObj := func(id int, data []byte) {
		offsets[id] = final.Len()
		final.WriteString(fmt.Sprintf("%d 0 obj\n", id))
		final.Write(data)
		final.WriteString("\nendobj\n")
	}

	// Font object (Helvetica)
	fontData := []byte("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
	writeObj(fontID, fontData)

	fontBoldData := []byte("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>")
	writeObj(fontID+1, fontBoldData)

	// Content streams
	for i, content := range pageContents {
		streamData := content
		streamDict := fmt.Sprintf("<< /Length %d >>", len(streamData))
		var obj bytes.Buffer
		obj.WriteString(streamDict)
		obj.WriteString("\nstream\n")
		obj.Write(streamData)
		obj.WriteString("\nendstream")
		writeObj(contentIDs[i], obj.Bytes())
	}

	// Page objects
	for i := range pageContents {
		pageDict := fmt.Sprintf("<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 %d 0 R /F2 %d 0 R >> >> /Contents %d 0 R >>",
			pagesID, fontID, fontID+1, contentIDs[i])
		writeObj(pageIDs[i], []byte(pageDict))
	}

	// Pages object
	kids := make([]string, len(pageIDs))
	for i, id := range pageIDs {
		kids[i] = fmt.Sprintf("%d 0 R", id)
	}
	pagesDict := fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(kids, " "), len(pageIDs))
	writeObj(pagesID, []byte(pagesDict))

	// Catalog
	catalogDict := fmt.Sprintf("<< /Type /Catalog /Pages %d 0 R >>", pagesID)
	writeObj(catalogID, []byte(catalogDict))

	// Xref table
	xrefOffset := final.Len()
	final.WriteString("xref\n")
	final.WriteString(fmt.Sprintf("0 %d\n", fontID+2))
	final.WriteString("0000000000 65535 f \n")
	for id := 1; id <= fontID+1; id++ {
		if off, ok := offsets[id]; ok {
			final.WriteString(fmt.Sprintf("%010d 00000 n \n", off))
		} else {
			final.WriteString("0000000000 00000 n \n")
		}
	}

	// Trailer
	final.WriteString("trailer\n")
	final.WriteString(fmt.Sprintf("<< /Size %d /Root %d 0 R >>\n", fontID+2, catalogID))
	final.WriteString("startxref\n")
	final.WriteString(fmt.Sprintf("%d\n", xrefOffset))
	final.WriteString("%%EOF\n")

	return final.Bytes()
}

// ExtractReadableText extracts readable text from various file formats.
func ExtractReadableText(filename, mimeType string, data []byte) string {
	lowerName := strings.ToLower(filename)

	// Text-based formats
	if strings.HasSuffix(lowerName, ".md") || strings.HasSuffix(lowerName, ".txt") ||
		strings.HasSuffix(lowerName, ".csv") || mimeType == "text/plain" ||
		mimeType == "text/markdown" || mimeType == "text/csv" {
		return normalizeUTF8(string(data))
	}

	// HTML
	if strings.HasSuffix(lowerName, ".html") || strings.HasSuffix(lowerName, ".htm") ||
		mimeType == "text/html" {
		return stripHTMLTags(string(data))
	}

	// PDF
	if strings.HasSuffix(lowerName, ".pdf") || mimeType == "application/pdf" {
		return extractPDFText(data)
	}

	// Other text files only; binary formats (docx, xlsx, images) give no text.
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return ""
	}
	return normalizeUTF8(string(data))
}

func extractPDFText(data []byte) string {
	// Best-effort extraction of text from PDF content streams
	// Look for ( ... ) Tj and [ ... ] TJ operators
	// Handle both uncompressed and FlateDecode (zlib) compressed streams

	var allTextParts []string
	totalInflated := 0
	const maxTotalInflated = 16 << 20 // 16 MB total inflated cap
	foundStreams := false

	// Scan for stream ... endstream using bytes.Index (fast, no regex backtracking on binary)
	searchStart := 0
	for {
		streamIdx := bytes.Index(data[searchStart:], streamStartBytes)
		if streamIdx == -1 {
			break
		}
		streamIdx += searchStart

		// Find the newline after "stream"
		newlineIdx := streamIdx + len(streamStartBytes)
		if newlineIdx >= len(data) {
			break
		}
		// Skip \r\n, \n, or \r
		if data[newlineIdx] == '\r' {
			if newlineIdx+1 < len(data) && data[newlineIdx+1] == '\n' {
				newlineIdx += 2
			} else {
				newlineIdx += 1
			}
		} else if data[newlineIdx] == '\n' {
			newlineIdx += 1
		} else {
			// No newline after "stream", invalid
			searchStart = streamIdx + 1
			continue
		}

		// Find "endstream"
		endIdx := bytes.Index(data[newlineIdx:], streamEndBytes)
		if endIdx == -1 {
			break
		}
		endIdx += newlineIdx

		foundStreams = true
		streamContent := data[newlineIdx:endIdx]

		// Try to decompress as zlib (FlateDecode)
		var textToSearch []byte
		zlibReader, err := zlib.NewReader(bytes.NewReader(streamContent))
		if err == nil {
			// Read with 2MB per-stream cap
			limitedReader := io.LimitReader(zlibReader, 2<<20)
			decompressed, readErr := io.ReadAll(limitedReader)
			zlibReader.Close()
			if readErr == nil && len(decompressed) > 0 {
				// Check total inflated cap
				if totalInflated+len(decompressed) > maxTotalInflated {
					decompressed = decompressed[:maxTotalInflated-totalInflated]
				}
				totalInflated += len(decompressed)
				textToSearch = decompressed
			} else {
				textToSearch = streamContent
			}
		} else {
			textToSearch = streamContent
		}

		// Extract text from this stream
		textParts := extractTextFromStream(textToSearch)
		allTextParts = append(allTextParts, textParts...)

		searchStart = endIdx + len(streamEndBytes)
	}

	// Also search raw data as fallback (for uncompressed streams not caught above)
	// Only if no streams were found, to avoid duplicating text from compressed streams
	if !foundStreams {
		rawParts := extractTextFromStream(data)
		allTextParts = append(allTextParts, rawParts...)
	}

	result := strings.Join(allTextParts, " ")

	// Unescape PDF string escapes
	result = unescapePDFString(result)

	// Limit to 16KB
	if len(result) > 16384 {
		result = result[:16384]
	}

	return normalizeUTF8(result)
}

func extractTextFromStream(data []byte) []string {
	textParts := []string{}

	// Pattern for (text) Tj - handles escaped parens and backslashes
	matches := reTj.FindAllSubmatch(data, -1)
	for _, m := range matches {
		if len(m) > 1 {
			textParts = append(textParts, string(m[1]))
		}
	}

	// Pattern for [ (text) (text) ] TJ - handles escaped parens and backslashes
	matches = reTJ.FindAllSubmatch(data, -1)
	for _, m := range matches {
		if len(m) > 1 {
			// Parse array elements
			arrContent := m[1]
			elemMatches := reElem.FindAllSubmatch(arrContent, -1)
			for _, em := range elemMatches {
				if len(em) > 1 {
					textParts = append(textParts, string(em[1]))
				}
			}
		}
	}

	return textParts
}

func unescapePDFString(s string) string {
	// Unescape PDF string literals: \( \) \\ \n \r \t
	s = strings.ReplaceAll(s, "\\\\", "\\")
	s = strings.ReplaceAll(s, "\\(", "(")
	s = strings.ReplaceAll(s, "\\)", ")")
	s = strings.ReplaceAll(s, "\\n", "\n")
	s = strings.ReplaceAll(s, "\\r", "\r")
	s = strings.ReplaceAll(s, "\\t", "\t")
	return s
}

func normalizeUTF8(s string) string {
	// Replace invalid UTF-8 sequences
	var b strings.Builder
	for i, r := range s {
		if r == unicode.ReplacementChar && i < len(s) {
			// Check if it's actually invalid
			b.WriteRune('?')
		} else {
			b.WriteRune(r)
		}
	}
	// Normalize whitespace
	result := reCRLF.ReplaceAllString(b.String(), "\n")
	result = reSpaces.ReplaceAllString(result, " ")
	result = reNewlines.ReplaceAllString(result, "\n\n")
	return strings.TrimSpace(result)
}

func stripHTMLTags(s string) string {
	// Remove script and style tags entirely
	re := regexp.MustCompile(`(?is)<script[^>]*>.*?</script>`)
	s = re.ReplaceAllString(s, "")
	re = regexp.MustCompile(`(?is)<style[^>]*>.*?</style>`)
	s = re.ReplaceAllString(s, "")
	s = re.ReplaceAllString(s, "")

	// Remove all other tags
	re = regexp.MustCompile(`<[^>]+>`)
	s = re.ReplaceAllString(s, " ")

	// Decode common HTML entities
	s = strings.ReplaceAll(s, "&nbsp;", " ")
	s = strings.ReplaceAll(s, "&lt;", "<")
	s = strings.ReplaceAll(s, "&gt;", ">")
	s = strings.ReplaceAll(s, "&amp;", "&")
	s = strings.ReplaceAll(s, "&quot;", "\"")
	s = strings.ReplaceAll(s, "&#39;", "'")

	return normalizeUTF8(s)
}
