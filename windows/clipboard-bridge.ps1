$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$port = 17843
$allowedOrigins = @(
  "plugin://com.kuaijiegaitu.photoshop",
  "uxp://com.kuaijiegaitu.photoshop"
)
$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add("http://127.0.0.1:$port/")

try {
  $listener.Start()
  while ($listener.IsListening) {
    $context = $listener.GetContext()
    $request = $context.Request
    $response = $context.Response
    $origin = $request.Headers["Origin"]

    if ($origin -and $origin -notin $allowedOrigins) {
      $response.StatusCode = 403
      $response.Close()
      continue
    }

    if ($origin) {
      $response.Headers["Access-Control-Allow-Origin"] = $origin
      $response.Headers["Access-Control-Allow-Headers"] = "X-Quick-Edit"
      $response.Headers["Access-Control-Allow-Methods"] = "GET, OPTIONS"
      $response.Headers["Vary"] = "Origin"
    }
    $response.Headers["Cache-Control"] = "no-store"

    if ($request.HttpMethod -eq "OPTIONS") {
      $response.StatusCode = 204
      $response.Close()
      continue
    }

    if ($request.HttpMethod -eq "GET" -and $request.Url.AbsolutePath -eq "/health") {
      $response.Headers["X-Quick-Edit-Bridge"] = "1"
      $response.StatusCode = 204
      $response.Close()
      continue
    }

    if ($request.HttpMethod -ne "GET" -or $request.Url.AbsolutePath -ne "/clipboard") {
      $response.StatusCode = 404
      $response.Close()
      continue
    }

    if ($request.Headers["X-Quick-Edit"] -ne "clipboard") {
      $response.StatusCode = 403
      $response.Close()
      continue
    }

    try {
      if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) {
        $response.StatusCode = 404
        $response.Close()
        continue
      }

      $image = [System.Windows.Forms.Clipboard]::GetImage()
      if (-not $image) {
        $response.StatusCode = 404
        $response.Close()
        continue
      }

      $buffer = [System.IO.MemoryStream]::new()
      try {
        $image.Save($buffer, [System.Drawing.Imaging.ImageFormat]::Png)
        $bytes = $buffer.ToArray()
        $response.StatusCode = 200
        $response.ContentType = "image/png"
        $response.ContentLength64 = $bytes.Length
        $response.OutputStream.Write($bytes, 0, $bytes.Length)
      } finally {
        $buffer.Dispose()
        $image.Dispose()
        $response.Close()
      }
    } catch {
      $response.StatusCode = 500
      $response.Close()
    }
  }
} finally {
  if ($listener.IsListening) { $listener.Stop() }
  $listener.Close()
}
