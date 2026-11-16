"""Build the two-page 050G fixture from the synthetic 050F chart test."""
import sys
from pathlib import Path

SERVER = Path(__file__).resolve().parents[3] / "server"
sys.path.insert(0, str(SERVER))

from tests.test_pptx_chart_compat import A, fixture_parts, zip_bytes  # noqa: E402
from scripts.pptx_chart_compat import create_copy  # noqa: E402


def add_shape(slide, geometry, color, x, y):
    shape = f'''<p:sp xmlns:a="{A}"><p:nvSpPr><p:cNvPr id="502" name="050G {geometry}"/>
    <p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>
    <a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="1200000" cy="900000"/></a:xfrm>
    <a:prstGeom prst="{geometry}"><a:avLst/></a:prstGeom>
    <a:solidFill><a:srgbClr val="{color}"/></a:solidFill>
    <a:ln><a:noFill/></a:ln></p:spPr></p:sp>'''
    return slide.replace(b"</p:spTree>", shape.encode() + b"</p:spTree>", 1)


if __name__ == "__main__":
    run = Path(sys.argv[1]).resolve()
    run.mkdir(parents=True, exist_ok=False)
    parts = fixture_parts("embedded", "external")
    one, two = "ppt/slides/slide1.xml", "ppt/slides/slide2.xml"
    parts[one] = add_shape(parts[one], "rtTriangle", "0F766E", 7600000, 500000)
    parts[two] = add_shape(parts[two], "ellipse", "D97706", 750000, 2850000)
    source = run / "fixture-source.pptx"
    source.write_bytes(zip_bytes(parts))
    create_copy(source, run / "fixture.pptx")
