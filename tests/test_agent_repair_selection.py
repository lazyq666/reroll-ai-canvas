import unittest

from PIL import Image

from infinite_canvas.agent_repair_selection import grid_image, preview_image, selection_mask
from infinite_canvas.image_repair import ImageRepairError


class SelectionTests(unittest.TestCase):
    def test_grid_zoom_and_red_overlay_leave_source_and_unselected_pixels_intact(self):
        source = Image.new("RGBA", (1000, 500), "blue")
        source.paste("green", (500, 0, 1000, 500))
        zoom = grid_image(source, [500, 0, 1000, 1000])
        self.assertGreater(zoom.width, 500)
        # The rulers sit outside the entire 1600 x 1600 crop, including the top left.
        self.assertEqual((1712, 1654), zoom.size)
        self.assertEqual((0, 128, 0), zoom.getpixel((80, 40)))
        mask = selection_mask(source.size, [{"type": "box", "coords": [0, 0, 500, 1000]}])
        preview = preview_image(source, mask)
        self.assertEqual((0, 128, 0), preview.convert("RGB").getpixel((500, 100)))
        red, _, blue = preview.convert("RGB").getpixel((499, 100))
        self.assertTrue(0 < red < 255 and 0 < blue < 255)
        self.assertEqual((0, 0, 255, 255), source.getpixel((499, 100)))

    def test_crop_ruler_lines_follow_round_global_coordinates(self):
        source = Image.new("RGB", (1000, 500), "white")
        zoom = grid_image(source, [480, 200, 880, 800])
        # Global x=500 lies 5% into the cropped view, at 80 px after the ruler.
        self.assertNotEqual((255, 255, 255), zoom.getpixel((76 + 80, 95)))
        self.assertEqual((255, 255, 255), zoom.getpixel((76 + 85, 95)))

    def test_rejects_empty_out_of_bounds_and_ambiguous_coordinates(self):
        for kind, coords in [("box", [1, 2, 1, 3]), ("box", [0, 0, 1001, 500]),
                             ("rect", [95, 0, 6, 3]), ("polygon", [1, 1, 2, 2, 3, 3]),
                             ("ellipse", [50, 50, True, 5]), ("rect", [1, float("nan"), 2, 3])]:
            with self.subTest(kind=kind), self.assertRaises(ImageRepairError):
                selection_mask((100, 100), [{"type": kind, "coords": coords}])

    def test_union_expands_in_original_pixels_without_gray_or_wrapped_edges(self):
        image = selection_mask((100, 50), [
            {"type": "box", "coords": [0, 200, 100, 400]},
            {"type": "rect", "coords": [20, 10, 3, 2]},
            {"type": "polygon", "coords": [500, 400, 600, 400, 550, 600]},
            {"type": "polygon", "unit": "px", "coords": [65, 25, 70, 25, 70, 30]},
            {"type": "ellipse", "coords": [80, 30, 5, 10]},
        ], 3)
        self.assertEqual("L", image.mode)
        self.assertEqual({0, 255}, {pixel for _, pixel in image.getcolors()})
        for point in [(0, 7), (12, 22), (25, 10), (55, 26), (69, 26), (88, 30)]:
            self.assertEqual(255, image.getpixel(point), point)
        for point in [(13, 15), (26, 10), (99, 7), (89, 30), (0, 23)]:
            self.assertEqual(0, image.getpixel(point), point)
