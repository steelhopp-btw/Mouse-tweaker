Add-Type -AssemblyName System.Drawing

$size = 1024
$bmp = New-Object System.Drawing.Bitmap($size, $size)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

$bg = [System.Drawing.Color]::FromArgb(255, 31, 74, 55)
$bgLight = [System.Drawing.Color]::FromArgb(255, 47, 107, 82)
$fg = [System.Drawing.Color]::FromArgb(255, 232, 245, 236)

$bgBrush = New-Object System.Drawing.SolidBrush($bg)
$bgLightBrush = New-Object System.Drawing.SolidBrush($bgLight)
$fgBrush = New-Object System.Drawing.SolidBrush($fg)

$g.FillPath($bgBrush, (New-RoundedPath 40 40 944 944 230))
$g.FillPath($bgLightBrush, (New-RoundedPath 112 112 800 800 190))

$body = New-RoundedPath 352 208 320 608 160
$g.FillPath($fgBrush, $body)

$dividerPen = New-Object System.Drawing.Pen($bgLight, 26)
$dividerPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$dividerPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$g.DrawLine($dividerPen, 358, 392, 666, 392)

$g.FillPath($bgLightBrush, (New-RoundedPath 482 260 60 132 30))

$g.Dispose()
$bmp.Save((Join-Path $PSScriptRoot 'icon-source.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output 'icon-source.png created'
