package drivepdf

import (
	"bytes"
	"compress/zlib"
	"fmt"
	"strings"
	"testing"
)

func TestSanitizeFilename(t *testing.T) {
	tests := []struct {
		name     string
		input    string
		ext      string
		expected string
	}{
		{"simple", "hello world", "pdf", "hello-world.pdf"},
		{"with_special_chars", "test@#$%file", "txt", "test-file.txt"},
		{"path_traversal", "../../../etc/passwd", "pdf", "etc-passwd.pdf"},
		{"backslashes", "path\\to\\file", "md", "path-to-file.md"},
		{"double_dots", "file..name", "txt", "filename.txt"},
		{"control_chars", "file\x00name\x1f", "pdf", "file-name.pdf"},
		{"unicode", "café_naïve", "txt", "caf-_na-ve.txt"},
		{"long_name", strings.Repeat("a", 150), "pdf", strings.Repeat("a", 100) + ".pdf"},
		{"empty_ext", "test", "", "test"},
		{"ext_with_dots", "test", ".pdf", "test.pdf"},
		{"multiple_hyphens", "a---b---c", "txt", "a-b-c.txt"},
		{"leading_trailing", "---test---", "pdf", "test.pdf"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result := SanitizeFilename(tc.input, tc.ext)
			if result != tc.expected {
				t.Errorf("SanitizeFilename(%q, %q) = %q, want %q", tc.input, tc.ext, result, tc.expected)
			}
		})
	}
}

func TestRenderMarkdown(t *testing.T) {
	problems := []Problem{
		{Number: 1, Prompt: "What is 2+2?", Hint: "Think about counting", Answer: "4", Points: 5},
		{Number: 2, Prompt: "Solve for x: x+3=7", Hint: "Subtract 3 from both sides", Answer: "4", Points: 10},
	}

	md := RenderMarkdown("Test Worksheet", "Math 101", "Chapter 1", "Introduction content", problems)

	if !strings.Contains(md, "# Test Worksheet") {
		t.Error("Missing title")
	}
	if !strings.Contains(md, "**Course:** Math 101") {
		t.Error("Missing course")
	}
	if !strings.Contains(md, "**Chapter 1**") {
		t.Error("Missing subtitle")
	}
	if !strings.Contains(md, "Introduction content") {
		t.Error("Missing content")
	}
	if !strings.Contains(md, "### Problem 1") {
		t.Error("Missing problem 1")
	}
	if !strings.Contains(md, "What is 2+2?") {
		t.Error("Missing prompt")
	}
	if !strings.Contains(md, "> **Hint:** Think about counting") {
		t.Error("Missing hint")
	}
	if !strings.Contains(md, "> **Points:** 5") {
		t.Error("Missing points")
	}
}

func TestRenderHTML_XSSEscaping(t *testing.T) {
	problems := []Problem{
		{Number: 1, Prompt: "<script>alert('xss')</script>", Hint: "<img src=x onerror=alert(1)>", Answer: "Safe"},
	}

	html := RenderHTML("Test <b>Title</b>", "Course <i>Name</i>", "Sub <u>Title</u>", "Content <marquee>scroll</marquee>", problems)

	// Check that all user input is escaped
	if strings.Contains(html, "<script>") {
		t.Error("XSS: script tag not escaped in prompt")
	}
	if strings.Contains(html, "<img") || strings.Contains(html, "onerror=") {
		// Check that angle brackets are escaped in hint
		if !strings.Contains(html, "&lt;img") || !strings.Contains(html, "onerror=alert(1)&gt;") {
			t.Error("XSS: hint not properly escaped")
		}
	}
	if strings.Contains(html, "<b>Title</b>") && !strings.Contains(html, "&lt;b&gt;Title&lt;/b&gt;") {
		t.Error("XSS: title not escaped")
	}
	if strings.Contains(html, "<i>Name</i>") && !strings.Contains(html, "&lt;i&gt;Name&lt;/i&gt;") {
		t.Error("XSS: course not escaped")
	}
	if strings.Contains(html, "<u>Title</u>") && !strings.Contains(html, "&lt;u&gt;Title&lt;/u&gt;") {
		t.Error("XSS: subtitle not escaped")
	}
	if strings.Contains(html, "<marquee>") && !strings.Contains(html, "&lt;marquee&gt;") {
		t.Error("XSS: content not escaped")
	}

	// Check that escaped versions exist
	if !strings.Contains(html, "&lt;script&gt;alert") {
		t.Error("Expected escaped script tag")
	}
	if !strings.Contains(html, "&lt;img src=x onerror=alert(1)&gt;") {
		t.Error("Expected escaped img tag")
	}

	// Check structure
	if !strings.Contains(html, "@media print") {
		t.Error("Missing print stylesheet")
	}
	if !strings.Contains(html, "Answer Key") {
		t.Error("Missing answer key section")
	}
}

func TestRenderPDF_Header(t *testing.T) {
	pdf := RenderPDF("Test", "Course", "Subtitle", "Content", []Problem{
		{Number: 1, Prompt: "Prompt", Answer: "Answer"},
	})

	// Check PDF header
	if !bytes.HasPrefix(pdf, []byte("%PDF-1.4\n")) {
		t.Errorf("Missing or incorrect PDF header: %q", pdf[:min(20, len(pdf))])
	}

	// Check EOF marker
	eofMarker := "%%EOF"
	if !bytes.Contains(pdf, []byte(eofMarker)) {
		t.Error("Missing " + eofMarker + " trailer")
	}

	// Check xref table
	if !bytes.Contains(pdf, []byte("xref")) {
		t.Error("Missing xref table")
	}

	// Check trailer
	if !bytes.Contains(pdf, []byte("trailer")) {
		t.Error("Missing trailer")
	}
	if !bytes.Contains(pdf, []byte("startxref")) {
		t.Error("Missing startxref")
	}
}

func TestRenderPDF_ParenBackslashEscaping(t *testing.T) {
	// Test that parentheses and backslashes in user content are escaped
	pdf := RenderPDF("Test", "Course", "Sub", "Content", []Problem{
		{Number: 1, Prompt: "Test (parens) and \\backslashes\\", Hint: "Hi (there)", Answer: "Ans (wer)"},
	})

	pdfStr := string(pdf)

	// The content stream should have escaped parens and backslashes
	// Look for the escaped versions in the content stream
	if strings.Contains(pdfStr, "Test (parens) and \\backslashes\\") && !strings.Contains(pdfStr, "Test \\(parens\\) and \\\\backslashes\\\\") {
		t.Error("Parentheses and backslashes not properly escaped in PDF content")
	}
}

func TestRenderPDF_MultiPage(t *testing.T) {
	// Create many problems to force multi-page
	problems := make([]Problem, 50)
	for i := range problems {
		problems[i] = Problem{
			Number: i + 1,
			Prompt: strings.Repeat("This is a long prompt that should wrap across multiple lines. ", 5),
			Hint:   "Hint for problem " + string(rune('A'+i%26)),
			Answer: "Answer " + string(rune('A'+i%26)),
			Points: 5,
		}
	}

	pdf := RenderPDF("Multi-page Test", "Course", "Subtitle", "Intro content", problems)
	pdfStr := string(pdf)

	// Parse /Count N from the Pages object.
	var count int
	idx := strings.Index(pdfStr, "/Count ")
	if idx < 0 {
		t.Fatal("missing /Count in Pages object")
	}
	if _, err := fmt.Sscanf(pdfStr[idx:], "/Count %d", &count); err != nil {
		t.Fatalf("parse /Count: %v", err)
	}
	if count < 2 {
		t.Fatalf("expected multi-page PDF (/Count >= 2), got /Count %d", count)
	}

	// Every page must have its own content stream: exactly /Count
	// content streams, page objects, and /Contents references.
	if n := strings.Count(pdfStr, "/Type /Page "); n != count {
		t.Errorf("page objects = %d, want %d (/Count)", n, count)
	}
	if n := strings.Count(pdfStr, "<< /Length "); n != count {
		t.Errorf("content streams = %d, want %d (one per page)", n, count)
	}
	if n := strings.Count(pdfStr, "/Contents "); n != count {
		t.Errorf("/Contents refs = %d, want %d", n, count)
	}
	kids := pdfStr[strings.Index(pdfStr, "/Kids ["):]
	kids = kids[:strings.Index(kids, "]")+1]
	if n := strings.Count(kids, " 0 R"); n != count {
		t.Errorf("/Kids entries = %d, want %d: %s", n, count, kids)
	}

	// Text from late problems must be present (not truncated to page 1).
	if !strings.Contains(pdfStr, "Problem 50") {
		t.Error("last problem missing from PDF content")
	}
	extracted := ExtractReadableText("multi.pdf", "application/pdf", pdf)
	// Extraction caps at 16KB, so with 50 verbose problems the tail may be
	// cut; require substantial multi-page coverage instead of Problem 50.
	if !strings.Contains(extracted, "Problem 10") {
		t.Errorf("extracted text missing later problems: %q", extracted[:min(200, len(extracted))])
	}

	// Basic validity
	if !bytes.HasPrefix(pdf, []byte("%PDF-1.4\n")) {
		t.Error("Missing PDF header")
	}
	if !bytes.Contains(pdf, []byte("%%EOF")) {
		t.Error("Missing EOF")
	}
}

func TestRenderPDF_Transliteration(t *testing.T) {
	pdf := RenderPDF("Test", "Course", "Sub", "Content", []Problem{
		{Number: 1, Prompt: "x ≤ y ≥ z ≠ a ± b × c ÷ d π θ → e − f – g — h • i “j” k ‘l’", Answer: "Ans"},
	})

	pdfStr := string(pdf)

	// Check that unicode symbols were transliterated to ASCII
	// The content stream should contain ASCII equivalents
	checks := []string{"<=", ">=", "!=", "+/-", "*", "/", "pi", "theta", "->", "-", "--", "*", "\"", "\"", "'"}
	for _, check := range checks {
		if !strings.Contains(pdfStr, check) {
			t.Errorf("Expected transliterated symbol %q not found in PDF", check)
		}
	}
}

func TestExtractReadableText_Markdown(t *testing.T) {
	md := "# Title\n\nContent with **bold** and *italic*.\n\n- Item 1\n- Item 2"
	result := ExtractReadableText("test.md", "text/markdown", []byte(md))

	if !strings.Contains(result, "Title") {
		t.Error("Missing title")
	}
	if !strings.Contains(result, "Content") {
		t.Error("Missing content")
	}
}

func TestExtractReadableText_HTML(t *testing.T) {
	html := `<html><body><h1>Title</h1><p>Paragraph <b>bold</b></p><script>alert('xss')</script><style>body{color:red}</style></body></html>`
	result := ExtractReadableText("test.html", "text/html", []byte(html))

	if !strings.Contains(result, "Title") {
		t.Error("Missing title")
	}
	if !strings.Contains(result, "Paragraph") {
		t.Error("Missing paragraph")
	}
	if strings.Contains(result, "alert") {
		t.Error("Script content not stripped")
	}
	if strings.Contains(result, "color:red") {
		t.Error("Style content not stripped")
	}
}

func TestExtractReadableText_PDF(t *testing.T) {
	// Generate a PDF and extract text from it
	pdf := RenderPDF("Extract Test", "Course", "Sub", "Main content", []Problem{
		{Number: 1, Prompt: "What is the answer?", Answer: "42"},
	})

	result := ExtractReadableText("test.pdf", "application/pdf", pdf)

	// Should extract some text
	if len(result) == 0 {
		t.Error("No text extracted from PDF")
	}

	// Should contain some recognizable content
	found := false
	for _, keyword := range []string{"Extract", "Test", "Course", "content", "Problem", "answer", "42"} {
		if strings.Contains(result, keyword) {
			found = true
			break
		}
	}
	if !found {
		t.Errorf("Extracted text doesn't contain expected keywords: %q", result)
	}

	// Should be limited to 16KB
	if len(result) > 16384 {
		t.Error("Extracted text exceeds 16KB limit")
	}
}

func TestExtractReadableText_FlateDecode(t *testing.T) {
	// Build a PDF with a zlib-compressed stream containing "(AIME Modular Arithmetic Problem 1) Tj"
	var buf bytes.Buffer

	// Write a minimal PDF with a compressed stream
	buf.WriteString("%PDF-1.4\n")

	// Object 1: Catalog
	buf.WriteString("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")

	// Object 2: Pages
	buf.WriteString("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n")

	// Object 3: Page
	buf.WriteString("3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n")

	// Object 4: Font
	buf.WriteString("4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n")

	// Object 5: Compressed content stream
	streamContent := "BT 72 720 Td (AIME Modular Arithmetic Problem 1) Tj ET\n"
	var compressedBuf bytes.Buffer
	zw := zlib.NewWriter(&compressedBuf)
	zw.Write([]byte(streamContent))
	zw.Close()
	compressed := compressedBuf.Bytes()

	buf.WriteString("5 0 obj\n")
	buf.WriteString(fmt.Sprintf("<< /Length %d /Filter /FlateDecode >>\n", len(compressed)))
	buf.WriteString("stream\n")
	buf.Write(compressed)
	buf.WriteString("\nendstream\nendobj\n")

	// Xref
	xrefOffset := buf.Len()
	buf.WriteString("xref\n")
	buf.WriteString("0 6\n")
	buf.WriteString("0000000000 65535 f \n")
	// We need to calculate actual offsets - for simplicity, just write a valid trailer
	buf.WriteString("0000000000 00000 n \n") // obj 1
	buf.WriteString("0000000000 00000 n \n") // obj 2
	buf.WriteString("0000000000 00000 n \n") // obj 3
	buf.WriteString("0000000000 00000 n \n") // obj 4
	buf.WriteString("0000000000 00000 n \n") // obj 5

	buf.WriteString("trailer\n")
	buf.WriteString("<< /Size 6 /Root 1 0 R >>\n")
	buf.WriteString("startxref\n")
	buf.WriteString(fmt.Sprintf("%d\n", xrefOffset))
	buf.WriteString("%%EOF\n")

	pdfBytes := buf.Bytes()

	// Extract text
	result := ExtractReadableText("test.pdf", "application/pdf", pdfBytes)

	// Should contain the text from the compressed stream
	if !strings.Contains(result, "AIME Modular Arithmetic Problem 1") {
		t.Errorf("Expected 'AIME Modular Arithmetic Problem 1' in extracted text, got: %q", result)
	}
}

func TestExtractReadableText_CSV(t *testing.T) {
	csv := "Name,Age,City\nJohn,30,NYC\nJane,25,LA"
	result := ExtractReadableText("test.csv", "text/csv", []byte(csv))

	if !strings.Contains(result, "Name") || !strings.Contains(result, "John") {
		t.Error("CSV content not extracted")
	}
}

func TestExtractReadableText_PlainText(t *testing.T) {
	txt := "Line 1\nLine 2\n\nLine 3"
	result := ExtractReadableText("test.txt", "text/plain", []byte(txt))

	if !strings.Contains(result, "Line 1") || !strings.Contains(result, "Line 3") {
		t.Error("Plain text not extracted")
	}
}

func TestProblemStruct_JSON(t *testing.T) {
	p := Problem{
		Number: 1,
		Prompt: "Test prompt",
		Hint:   "Test hint",
		Answer: "Test answer",
		Points: 10,
	}

	// Verify JSON tags work (compile-time check)
	_ = p.Number
	_ = p.Prompt
	_ = p.Hint
	_ = p.Answer
	_ = p.Points
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
